import { ROLE_KEYS } from '../../rbac/role-keys';
import { BadRequestException, ForbiddenException, GoneException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { randomBytes, createHash, randomInt } from 'node:crypto';
import { ConsentPolicyKind, UserStatus } from '../../generated/prisma';
import { ConsentService } from '../consent/consent.service';
import {
  consentPolicyTextFor,
  DEFAULT_CONSENT_LOCALE,
  resolveConsentLocale,
} from '../consent/consent.types';
import { StudyConfigService } from '../study-config/study-config.service';
import { GeographyService } from '../geography/geography.service';
import { NicRegistryService } from '../nic-registry/nic-registry.service';
import { TenantPrismaService } from '../../tenancy/tenant-prisma.service';
import { getOrgStore, requireActor, requireOrgId } from '../../tenancy/org-context';
import { PasswordService } from '../../auth/password.service';
import { TokenService } from '../../auth/token.service';
import { ROLE_MATRIX, type ModulePermission, type PermissionAction, type PermissionModule, type RoleDef } from '../../rbac/role-matrix';
import { PermissionGrantsService } from '../permission-grants/permission-grants.service';
import { AuditService } from '../audit/audit.service';
import { ConfigService } from '../../config/config.service';
import { MailerService } from '../../mailer/mailer.service';
import { clearExpiredLock, registerFailedLogin } from './login-lockout';
import { AuthRepository, conflictFor, DEFAULT_TEMP_PASSWORD, type ConsentAcceptanceInput } from './auth.repository';
import type { SessionContext, SessionOrg, SessionUser, SignupPendingApprovalView } from './session.types';
import type {
  ChangePasswordDto, ConsentDto, ForgotPasswordDto, RequestLoginOtpDto, ResetPasswordDto, SignupDto, VerifyLoginOtpDto,
  VerifyRegistrationNumberDto, VerifyRegistrationNumberView,
} from './auth.contract';
import { SmsService } from '../../sms/sms.service';
import { toSaudiMobileE164 } from '../../common/validation/saudi-mobile';
import { latestDeactivationReason } from '../organizations/deactivation-reason';

const PASSWORD_RESET_TTL_MINUTES = 30;
// RIO MFA — same TTL/attempt budget as CitizenService's OTP challenge,
// applied here to StaffOtpChallenge for the exact same reasons.
const LOGIN_OTP_TTL_MINUTES = 10;
const LOGIN_OTP_MAX_ATTEMPTS = 5;

// The subset of a user row (with its org) this service reads.
interface UserWithOrg {
  id: string;
  name: string;
  email: string;
  mobileNumber: string | null;
  roleId: string;
  status: UserStatus;
  passwordHash: string | null;
  consentedAt: Date | null;
  consentedPolicyVersion: string | null;
  sharingConsentedAt: Date | null;
  sharingConsentedPolicyVersion: string | null;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
  mustChangePassword: boolean;
  sessionVersion: number;
  org: {
    id: string; name: string; logoUrl: string | null; region: string[];
    email: string | null; sector: string | null; villages: string[]; isActive: boolean; createdAt: Date;
    purpose: string | null; registrationNumber: string | null;
    regionId: string | null;
    orgGovernorates?: { governorateId: string }[];
    orgCenters?: { centerId: string }[];
  };
}

// NOTE on session revocation: auth is stateless JWT (JWT_EXPIRES_IN, default
// 12h) with no server-side denylist. Login and me() re-check org.isActive and
// re-read the role from the DB, but a token already in a client's hands stays
// valid until it expires even if the user's role/status or the org changes.
// Full revocation (short-lived access tokens + refresh, or a token/jti denylist)
// is deferred; keep JWT_EXPIRES_IN short in security-sensitive deployments.
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly tenant: TenantPrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly repo: AuthRepository,
    private readonly mailer: MailerService,
    private readonly config: ConfigService,
    private readonly sectors: StudyConfigService,
    private readonly geography: GeographyService,
    // Signup gate: the registration number must be a NIC number in the
    // published entity registry.
    private readonly nicRegistry: NicRegistryService,
    // RIO-DATA-001 — resolves/validates the active policy of each consent
    // kind during signup and the post-login re-prompt.
    private readonly consentPolicies: ConsentService,
    private readonly permissionGrants: PermissionGrantsService,
    // RIO MFA — "Sign in with OTP" over SMS.
    private readonly sms: SmsService,
  ) {}

  async login(email: string, password: string): Promise<SessionContext> {
    const found = (await this.tenant.runAsSupervisor((tx) =>
      tx.user.findUnique({ where: { email }, include: { org: { include: { orgGovernorates: true, orgCenters: true } } } }),
    )) as UserWithOrg | null;

    if (!found || !found.passwordHash) {
      // Burn a comparable amount of CPU as a real verify so an attacker cannot
      // distinguish "no such user" from "wrong password" by response time.
      await this.passwords.verifyDummy(password);
      throw new UnauthorizedException({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }
    if (found.lockedUntil && found.lockedUntil.getTime() > Date.now()) {
      // A locked account answers exactly like a wrong password (same body, same cost), so the
      // lock state cannot be used to discover which emails have accounts. The attempt is
      // refused even if the password happens to be right.
      await this.passwords.verifyDummy(password);
      throw new UnauthorizedException({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }
    if (found.lockedUntil) {
      // The lock has expired: start counting from zero again, otherwise the stale count would
      // re-lock the account on the very first mistyped password.
      await this.tenant.runAsOrg(found.org.id, (tx) => clearExpiredLock(tx, found.id));
    }

    const ok = await this.passwords.verify(found.passwordHash, password);
    if (!ok) {
      await this.tenant.runAsOrg(found.org.id, (tx) => registerFailedLogin(tx, found.id));
      throw new UnauthorizedException({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }

    // Credentials are valid — but a deactivated org must not yield a session.
    // (Checked post-verification so org state is never revealed to an
    // unauthenticated caller.)
    if (found.status === UserStatus.disabled) {
      throw new ForbiddenException({ error: { code: 'USER_DISABLED', message: 'This user account is disabled' } });
    }

    if (!found.org.isActive) {
      // UAT ORG-10 (30 Nov retest) — the organisation's users see why it is
      // inactive. Only after their password was verified (above), so the
      // reason is never shown to someone who doesn't belong to it.
      const reason = await this.tenant.runAsOrg(found.org.id, (tx) =>
        latestDeactivationReason(tx, found.org.id),
      );
      throw new ForbiddenException({
        error: {
          code: 'ORG_INACTIVE',
          message: 'This organization is not active',
          ...(reason ? { details: { reason } } : {}),
        },
      });
    }

    await this.tenant.runAsOrg(found.org.id, (tx) =>
      tx.user.update({ where: { id: found.id }, data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() } }),
    );

    const role = this.roleOf(found.roleId);
    // Populate the request store with the now-authenticated identity so the
    // audit write (and any later work in this request) has an org context.
    const store = getOrgStore();
    if (store) {
      store.orgId = found.org.id;
      store.actorId = found.id;
      store.role = role.key;
    }
    await this.audit.record({ action: 'login', entityType: 'user', entityId: found.id, entityLabel: found.email });

    const token = this.tokens.sign({ sub: found.id, orgId: found.org.id, roleKey: role.key, sessionVersion: found.sessionVersion });
    return this.buildSession(found, role, token);
  }

  async me(): Promise<SessionContext> {
    const actorId = requireActor();
    const found = (await this.tenant.runInOrgContext((tx) =>
      tx.user.findUnique({ where: { id: actorId }, include: { org: { include: { orgGovernorates: true, orgCenters: true } } } }),
    )) as UserWithOrg | null;
    if (!found) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    // Stop refreshing a session (and re-issuing a token) once the org is
    // deactivated. NOTE: this does not revoke an already-issued token before it
    // expires — stateless JWTs have no server-side revocation yet (see below).
    if (found.status === UserStatus.disabled) {
      throw new ForbiddenException({ error: { code: 'USER_DISABLED', message: 'This user account is disabled' } });
    }

    if (!found.org.isActive) {
      throw new ForbiddenException({ error: { code: 'ORG_INACTIVE', message: 'This organization is not active' } });
    }
    const role = this.roleOf(found.roleId);
    const token = this.tokens.sign({ sub: found.id, orgId: found.org.id, roleKey: role.key, sessionVersion: found.sessionVersion });
    return this.buildSession(found, role, token);
  }

  async logout(): Promise<void> {
    // 401 if not authenticated. Not stateless — bumping sessionVersion below
    // invalidates every outstanding token for this user, not just the one
    // presented here (see JwtAuthGuard's sessionVersion check).
    const actorId = requireActor();
    const found = (await this.tenant.runInOrgContext((tx) =>
      tx.user.findUnique({ where: { id: actorId } }),
    )) as { email: string } | null;
    await this.audit.record({
      action: 'logout', entityType: 'user', entityId: actorId,
      entityLabel: found?.email ?? actorId,
    });
    await this.tenant.runInOrgContext((tx) =>
      tx.user.update({ where: { id: actorId }, data: { sessionVersion: { increment: 1 } } }),
    );
  }

  /**
   * RIO-DATA-001 — the post-login re-prompt path. Registration now captures
   * both consents up front (see signup()), so this is reached only by:
   *   - accounts created before that change, which have no data-sharing
   *     consent on record at all, and
   *   - anyone whose accepted version is no longer the active one after a
   *     policy is superseded.
   *
   * Both consents are (re-)accepted together in one call, matching the
   * single-screen gate the client shows. Each is written as its own
   * acceptance row so the two remain independently auditable.
   */
  async consent(dto: ConsentDto = {}, ipAddress?: string | null): Promise<{
    consentedAt: string;
    policyVersion: string | null;
    sharingPolicyVersion: string | null;
  }> {
    const requestedLocale = dto.locale ?? DEFAULT_CONSENT_LOCALE;
    const actorId = requireActor();
    const orgId = requireOrgId();
    // POL-05 / RIO-NFR-002 — the re-accepting user's own role, snapshotted
    // onto each acceptance row alongside the request IP.
    const actorRole = getOrgStore()?.role ?? null;
    const now = new Date();
    // Read outside the tenant transaction: consent_policies is a global
    // reference table with no RLS (see ConsentService), and resolving both
    // kinds up front keeps the write below to a single round of statements.
    const { usePolicy, dataSharing } = await this.consentPolicies.getActivePolicies();

    // Prior acceptance state, read before the update overwrites it — this is
    // the "before" half of the audit entry's before/after pair. Null on a
    // first acceptance; the superseded version on a re-acceptance.
    const prior = await this.tenant.runInOrgContext((tx) =>
      tx.user.findUnique({
        where: { id: actorId },
        select: {
          consentedAt: true,
          consentedPolicyVersion: true,
          sharingConsentedAt: true,
          sharingConsentedPolicyVersion: true,
        },
      }),
    );
    const previousUseVersion = prior?.consentedPolicyVersion ?? null;
    const previousUseAt = prior?.consentedAt?.toISOString() ?? null;
    const previousSharingVersion = prior?.sharingConsentedPolicyVersion ?? null;
    const previousSharingAt = prior?.sharingConsentedAt?.toISOString() ?? null;

    await this.tenant.runInOrgContext(async (tx) => {
      // Accepting consent is the signal that an invited user has completed
      // onboarding (temp password already replaced by this point — consent
      // is only reachable post-login) — activate them here rather than
      // requiring an admin to flip status by hand afterward. A signed-in
      // NGO Admin from signup is already `active`, so this is a no-op for
      // them.
      await tx.user.update({
        where: { id: actorId },
        data: {
          consentedAt: now,
          consentedPolicyVersion: usePolicy.version,
          sharingConsentedAt: now,
          sharingConsentedPolicyVersion: dataSharing.version,
          status: UserStatus.active,
        },
      });
      // Snapshot the versioned policy text the user accepted (immutable
      // acceptance records — one per kind).
      await tx.consentAcceptance.createMany({
        data: [
          {
            orgId,
            userId: actorId,
            kind: ConsentPolicyKind.use_policy,
            policyVersion: usePolicy.version,
            // Snapshot the language the re-prompt was rendered in, same as
            // signup — an acceptance has to stand on its own, and "which
            // wording" now includes "which translation".
            policyText: consentPolicyTextFor(usePolicy, requestedLocale),
            policyLocale: resolveConsentLocale(usePolicy, requestedLocale),
            acceptedAt: now,
            role: actorRole,
            ipAddress: ipAddress ?? null,
          },
          {
            orgId,
            userId: actorId,
            kind: ConsentPolicyKind.data_sharing,
            policyVersion: dataSharing.version,
            policyText: consentPolicyTextFor(dataSharing, requestedLocale),
            policyLocale: resolveConsentLocale(dataSharing, requestedLocale),
            acceptedAt: now,
            role: actorRole,
            ipAddress: ipAddress ?? null,
          },
        ],
      });
    });

    // RIO-FR-Add-02 governance: each consent acceptance is itself an
    // auditable event, not just a stored timestamp — same append-only trail
    // as login/signup/password changes.
    // `changes` carries the version each consent moved from/to so the audit
    // detail view can show a real before/after pair: null -> v1 for a first
    // acceptance, v1 -> v2 for a re-acceptance after a policy bump.
    await this.audit.record({
      action: 'consent',
      entityType: 'user',
      entityId: actorId,
      entityLabel: `Accepted use policy ${usePolicy.version}`,
      changes: [
        { field: 'Use policy version', before: previousUseVersion, after: usePolicy.version },
        { field: 'Accepted at', before: previousUseAt, after: now.toISOString() },
      ],
    });
    await this.audit.record({
      action: 'consent',
      entityType: 'user',
      entityId: actorId,
      entityLabel: `Accepted data-sharing consent ${dataSharing.version}`,
      changes: [
        { field: 'Data-sharing consent version', before: previousSharingVersion, after: dataSharing.version },
        { field: 'Accepted at', before: previousSharingAt, after: now.toISOString() },
      ],
    });
    return {
      consentedAt: now.toISOString(),
      policyVersion: usePolicy.version,
      sharingPolicyVersion: dataSharing.version,
    };
  }

  /**
   * RIO-DATA-001 — resolves the two consents a registration claims to accept
   * against the currently-active policy of each kind.
   *
   * The submitted version is checked rather than trusted: a stale value means
   * the registrant read (and agreed to) different wording from what's live
   * now — most plausibly a signup form left open across a policy update — so
   * it's rejected and they're re-shown the current text. Accepting it would
   * file a consent record against text the user never saw.
   *
   * The same reasoning extends to language: the submitted locale selects
   * which of the policy's translations gets snapshotted, so an Arabic
   * registrant's acceptance records the Arabic wording they read rather than
   * the English source. The client sends only the locale — never the text —
   * so what is stored is always a server-held policy, not a client-supplied
   * string.
   */
  private async resolveSignupConsents(consent: SignupDto['consent']): Promise<ConsentAcceptanceInput[]> {
    const requestedLocale = consent.locale ?? DEFAULT_CONSENT_LOCALE;
    const submitted: Array<{ kind: ConsentPolicyKind; version: string }> = [
      { kind: ConsentPolicyKind.use_policy, version: consent.usePolicyVersion },
      { kind: ConsentPolicyKind.data_sharing, version: consent.dataSharingVersion },
    ];
    return Promise.all(
      submitted.map(async ({ kind, version }) => {
        // Throws NO_ACTIVE_CONSENT_POLICY (404) when a kind has no active
        // policy at all — a server misconfiguration, deliberately surfaced
        // rather than silently letting an un-consented account through.
        const active = await this.consentPolicies.getActivePolicy(kind);
        if (active.version !== version) {
          throw new BadRequestException({
            error: {
              code: 'CONSENT_VERSION_STALE',
              message:
                'The consent policy was updated while you were registering. Please review the current version and try again.',
              details: { kind, submittedVersion: version, currentVersion: active.version },
            },
          });
        }
        // Locale is resolved, not echoed: asking for Arabic against a policy
        // with no Arabic copy yields the English text, and the record has to
        // say so (see resolveConsentLocale).
        return {
          kind,
          version: active.version,
          text: consentPolicyTextFor(active, requestedLocale),
          locale: resolveConsentLocale(active, requestedLocale),
        };
      }),
    );
  }

  // Public NGO signup: creates the organisation + its first NGO Admin (RLS via
  // runAsOrg inside the repository). RIO-FR-010 (client-confirmed): no
  // session is issued here anymore — self-registration requires Center
  // (System Admin) approval before activation (repo creates the org with
  // isActive: false). The admin logs in normally via POST /auth/login once
  // OrganizationsService.approve has run and issued a real temporary
  // password — the one hashed below is a placeholder that's never revealed
  // or emailed, since login is blocked by ORG_INACTIVE regardless until then.
  //
  // RIO-DATA-001: consent IS recorded here, in the same transaction as the
  // org and admin rows — registration cannot complete without both the use
  // policy and the data-sharing consent. AuthService.consent() below is now
  // only the re-prompt path (accounts predating this, and policy bumps).
  // Behind POST /auth/verify-registration-number. UAT ORG-01: the duplicate
  // check runs here, at Verify time, instead of only on the final submit.
  // Only after the registry check passes (including the name match when a
  // name is sent) — the same order signup() uses, so this reveals nothing a
  // signup attempt with the same number and name wouldn't already.
  async verifyRegistrationNumber(dto: VerifyRegistrationNumberDto): Promise<VerifyRegistrationNumberView> {
    const { nicNumber, verified, reason } = await this.nicRegistry.check(dto.registrationNumber, dto.organizationName);
    if (!verified) return { verified, reason };
    if (await this.repo.findByRegistrationNumber(nicNumber)) {
      return { verified: false, reason: 'ALREADY_REGISTERED' };
    }
    return { verified: true };
  }

  async signup(dto: SignupDto, ipAddress?: string | null): Promise<SignupPendingApprovalView> {
    // The registration number must belong to an entity in the NIC registry —
    // checked before the duplicate lookup because "we've never heard of this
    // entity" is the more actionable answer, and because everything below
    // must key off the normalized form this returns (a number entered with
    // dashes or Arabic-Indic digits would otherwise slip past the duplicate
    // check and land as a second row for the same entity).
    // The organization name must also match the registry's English or Arabic
    // name for that number (case-insensitive).
    // UAT-12: mandatory, Saudi mobile only. Checked first — a pure format
    // check needs no lookup, so a typo fails fast before the registry call.
    const mobileNumber = toSaudiMobileE164(dto.mobileNumber);
    if (!mobileNumber) {
      throw new BadRequestException({
        error: { code: 'INVALID_MOBILE_NUMBER', message: 'Enter a valid Saudi mobile number (e.g. 05XXXXXXXX or +9665XXXXXXXX)' },
      });
    }
    const registrationNumber = await this.nicRegistry.assertRegistered(
      dto.registrationNumber,
      dto.organizationName,
    );
    // Friendly pre-checks (the DB unique constraint is still the source of
    // truth, handled inside the repository for the concurrent-signup race —
    // hence the duplicated error envelopes via the shared conflictFor()).
    if (await this.repo.findByRegistrationNumber(registrationNumber)) {
      throw conflictFor('registrationNumber');
    }
    if (await this.repo.findUserByEmail(dto.email)) {
      throw conflictFor('email');
    }
    await this.assertValidSector(dto.sector);
    // Resolved before any write: a stale/unknown consent version must fail
    // the registration outright, not after the org row already exists.
    const consents = await this.resolveSignupConsents(dto.consent);
    // Existence + hierarchy only (every Governorate belongs to the chosen
    // Region, every Center to a chosen Governorate) — there's no existing
    // org scope to check against yet, this org is brand new.
    await this.geography.validateHierarchy({
      regionId: dto.regionId,
      governorateIds: dto.governorateIds,
      centerIds: dto.centerIds,
    });

    const placeholderPasswordHash = await this.passwords.hash(DEFAULT_TEMP_PASSWORD);

    const { org, user } = await this.repo.createOrganisationAndAdmin({
      organizationName: dto.organizationName,
      sector: dto.sector,
      purpose: dto.purpose,
      // Normalized, not dto.registrationNumber — see assertRegistered.
      registrationNumber,
      email: dto.email,
      mobileNumber,
      passwordHash: placeholderPasswordHash,
      regionId: dto.regionId,
      governorateIds: dto.governorateIds,
      centerIds: dto.centerIds,
      consents,
      // POL-05 / RIO-NFR-002 — recorded on each consent acceptance.
      ipAddress,
    });

    // Attribute the audit entry to the new admin without issuing them a
    // session — nothing else runs as this actor in this request.
    const store = getOrgStore();
    if (store) {
      store.orgId = org.id;
      store.actorId = user.id;
      store.role = this.roleOf(user.roleId).key;
    }
    // before is null throughout: a create has no prior state, and recording
    // the pair explicitly is what lets the audit detail view render the
    // created values rather than an empty "no changes" panel.
    await this.audit.record({
      action: 'create',
      entityType: 'organization',
      entityId: org.id,
      entityLabel: org.name,
      organizationId: org.id,
      metadata: { pendingApproval: true },
      changes: [
        { field: 'Organization name', before: null, after: org.name },
        { field: 'Registration number', before: null, after: org.registrationNumber },
        { field: 'Sector', before: null, after: org.sector },
        { field: 'Email', before: null, after: org.email },
        { field: 'Admin account', before: null, after: user.email },
      ],
    });
    // RIO-DATA-001 governance: each consent is its own auditable event, same
    // append-only trail as the post-login consent() path below. Recorded per
    // kind rather than as one combined line so the audit log can answer
    // "when did this org accept the data-sharing consent" independently of
    // the use policy.
    for (const c of consents) {
      await this.audit.record({
        action: 'consent',
        entityType: 'user',
        entityId: user.id,
        entityLabel: `Accepted ${c.kind === ConsentPolicyKind.data_sharing ? 'data-sharing consent' : 'use policy'} ${c.version} at registration`,
        organizationId: org.id,
        // Always null -> version here: registration is by definition a first
        // acceptance, so there is no prior version to move from.
        changes: [
          {
            field: c.kind === ConsentPolicyKind.data_sharing ? 'Data-sharing consent version' : 'Use policy version',
            before: null,
            after: c.version,
          },
          { field: 'Accepted by', before: null, after: user.email },
        ],
      });
    }

    return { status: 'pending_approval', organizationName: org.name, email: user.email };
  }

  // Signed-in user replaces a signup-issued temporary password with one they
  // choose, clearing mustChangePassword. Authenticated via requireActor()
  // (no module permission needed — any logged-in user may change their own
  // password); the current-password check gates the write via RLS.
  async changePassword(dto: ChangePasswordDto): Promise<SessionContext> {
    const actorId = requireActor();
    const found = (await this.tenant.runInOrgContext((tx) =>
      tx.user.findUnique({ where: { id: actorId }, include: { org: { include: { orgGovernorates: true, orgCenters: true } } } }),
    )) as UserWithOrg | null;
    if (!found || !found.passwordHash) {
      throw new UnauthorizedException({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    if (!(await this.passwords.verify(found.passwordHash, dto.currentPassword))) {
      throw new UnauthorizedException({ error: { code: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect' } });
    }
    // Mirror login()/me(): a deactivated org must not get a re-issued session,
    // even mid change-password (checked post-verification, same rationale).
    if (!found.org.isActive) {
      throw new ForbiddenException({ error: { code: 'ORG_INACTIVE', message: 'This organization is not active' } });
    }
    const passwordHash = await this.passwords.hash(dto.newPassword);
    const updated = (await this.tenant.runInOrgContext((tx) =>
      tx.user.update({
        where: { id: actorId },
        // Replacing a temp password is unambiguous proof of a completed
        // first login — activate here too, not just on consent accept,
        // so status doesn't stay "invited" forever if a user closes the
        // tab before reaching the consent gate. sessionVersion increments
        // so any other session signed in with the old password is
        // invalidated (see JwtAuthGuard's sessionVersion check).
        data: {
          passwordHash,
          mustChangePassword: false,
          status: UserStatus.active,
          sessionVersion: { increment: 1 },
        },
        include: { org: { include: { orgGovernorates: true, orgCenters: true } } },
      }),
    )) as UserWithOrg;
    // Never log the actual password value — before/after stay null so the
    // entry only confirms *that* it changed, via the eye icon's "Password"
    // row, same field-label convention as Name/Email/Role elsewhere.
    await this.audit.record({ action: 'edit', entityType: 'user', entityId: updated.id, entityLabel: updated.email, changes: [{ field: 'Password', before: null, after: null }] });
    const role = this.roleOf(updated.roleId);
    const token = this.tokens.sign({ sub: updated.id, orgId: updated.org.id, roleKey: role.key, sessionVersion: updated.sessionVersion });
    return this.buildSession(updated, role, token);
  }

  // Always returns the same generic message regardless of whether the email
  // is registered — an existence-revealing response (or response latency,
  // hence no early-return short-circuit) would let an attacker enumerate
  // accounts. Silently no-ops (past the generic response) for an unknown
  // email, an org that's been deactivated, or an invited user with no
  // password set yet (nothing to "reset").
  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const email = dto.email.trim().toLowerCase();
    const genericResult = { message: 'If that email exists, a reset link has been sent.' };
    const found = (await this.tenant.runAsSupervisor((tx) =>
      tx.user.findUnique({ where: { email }, include: { org: true } }),
    )) as UserWithOrg | null;
    if (!found || !found.passwordHash || !found.org.isActive) {
      return genericResult;
    }

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000);

    await this.tenant.runAsOrg(found.org.id, async (tx) => {
      // Invalidate any still-outstanding tokens for this user first — only
      // the link just emailed should be able to reset the password.
      await tx.passwordResetToken.updateMany({
        where: { userId: found.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      await tx.passwordResetToken.create({
        data: { orgId: found.org.id, userId: found.id, tokenHash, expiresAt },
      });
    });

    const resetUrl = `${this.config.corsOrigin}/reset-password?token=${rawToken}`;
    // Never logged and never returned in the HTTP response — a reset token
    // is a bearer credential (unlike a temp password, no separate email
    // needs to also be known to use it), so unlike this file's other
    // dev-only reveals there is no lower-sensitivity fallback channel for
    // it. Exercise this flow locally either with a real (or Resend
    // sandbox) mailer configured, or in a test by mocking
    // MailerService.sendPasswordResetEmail and reading its call args.
    // UAT-11 (Ganesh's brief, 2026-09-29) — every system-triggered email
    // defaults to Arabic, not whichever language the triggering screen
    // happened to be in (the app's own default is English, so "match the
    // current screen" silently meant "English almost always" — not what
    // was asked for).
    await this.mailer.sendPasswordResetEmail(found.email, resetUrl, 'ar');
    return genericResult;
  }

  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const tokenHash = createHash('sha256').update(dto.token).digest('hex');
    const row = await this.tenant.runAsSupervisor((tx) =>
      tx.passwordResetToken.findUnique({ where: { tokenHash } }),
    );
    if (!row || row.consumedAt || row.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException({
        error: { code: 'INVALID_RESET_TOKEN', message: 'This reset link is invalid or has expired.' },
      });
    }

    const passwordHash = await this.passwords.hash(dto.password);
    const updated = await this.tenant.runAsOrg(row.orgId, async (tx) => {
      // Claim the link first, in the same transaction as the password change,
      // and only if it is still unused and unexpired. Two requests holding the
      // same link can both pass the read above; the database lets exactly one of
      // them claim it, and the other is rejected (rolling its transaction back).
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: row.id, consumedAt: null, expiresAt: { gt: new Date() } },
        data: { consumedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException({
          error: { code: 'INVALID_RESET_TOKEN', message: 'This reset link is invalid or has expired.' },
        });
      }
      const user = await tx.user.update({
        where: { id: row.userId },
        // sessionVersion increments so any session signed in under the old
        // password is invalidated, same as changePassword().
        data: { passwordHash, mustChangePassword: false, sessionVersion: { increment: 1 } },
      });
      return user;
    });
    await this.audit.record({
      action: 'edit', entityType: 'user', entityId: updated.id, entityLabel: updated.email,
      changes: [{ field: 'Password', before: null, after: null }], organizationId: row.orgId,
    });
    return { message: 'Password reset.' };
  }

  // RIO MFA — "Sign in with OTP". Same normalization CitizenService and
  // UsersService use, kept in step so a number matches regardless of which
  // path captured it (signup, invite, or a later profile edit).
  private normalizeMobile(mobile: string): string {
    return mobile.trim().replace(/[\s\-()]/g, '');
  }

  // Resolves `identifier` (whatever the single "Sign in with OTP" input
  // held) against the stored email/mobileNumber, and reports which channel
  // it matched on — 'sms' or 'email' — without ever telling the caller
  // whether a match happened. Shared by request/verify so both sides agree
  // on the same eligible-user definition.
  private async findOtpEligibleUser(identifier: string): Promise<{ user: UserWithOrg; channel: 'sms' | 'email' } | null> {
    const raw = identifier.trim();
    const asEmail = raw.toLowerCase();
    const asMobile = this.normalizeMobile(raw);
    const found = (await this.tenant.runAsSupervisor((tx) =>
      tx.user.findFirst({
        where: { OR: [{ email: asEmail }, ...(asMobile ? [{ mobileNumber: asMobile }] : [])] },
        include: { org: { include: { orgGovernorates: true, orgCenters: true } } },
      }),
    )) as UserWithOrg | null;
    if (!found || !found.org.isActive || found.status === UserStatus.disabled) return null;
    const channel: 'sms' | 'email' = found.email.toLowerCase() === asEmail ? 'email' : 'sms';
    // A channel with nothing to deliver to (no mobile on file, or email OTP
    // not yet enabled — see below) is not eligible, even though the account
    // itself exists.
    if (channel === 'sms' && !found.mobileNumber) return null;
    return { user: found, channel };
  }

  /**
   * RIO MFA — requests a one-time code for "Sign in with OTP". Same
   * generic-response security posture as forgotPassword: a non-existent,
   * disabled, or OTP-ineligible account (no mobile on file, or the
   * email-OTP channel not yet enabled) gets the exact same reply as an
   * eligible one, so this endpoint can't be used to enumerate accounts or
   * probe which channel a given identifier resolves to.
   *
   * Email delivery is deliberately not wired up yet (client decision — SMS
   * first, email deferred): the config flag
   * (`ConfigService.emailOtpEnabled`) and MailerService.sendLoginOtpEmail
   * both exist so flipping it on later is a one-line change, but until then
   * an `identifier` that only matches by email is treated the same as no
   * match at all (never a distinguishable error, for the same
   * non-enumeration reason as above).
   */
  async requestLoginOtp(dto: RequestLoginOtpDto): Promise<{ message: string; devCode?: string }> {
    const generic = { message: 'If this account can sign in with a one-time code, one was sent.' };
    const match = await this.findOtpEligibleUser(dto.identifier);
    if (!match) return generic;
    const { user, channel } = match;
    if (channel === 'email' && !this.config.emailOtpEnabled) return generic;

    const code = randomInt(100_000, 999_999).toString();
    const codeHash = await this.passwords.hash(code);
    const expiresAt = new Date(Date.now() + LOGIN_OTP_TTL_MINUTES * 60 * 1000);
    await this.tenant.runAsOrg(user.org.id, async (tx) => {
      // Only one outstanding code per user at a time — mirrors
      // forgotPassword's invalidate-then-create step.
      await tx.staffOtpChallenge.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      await tx.staffOtpChallenge.create({
        data: { orgId: user.org.id, userId: user.id, channel, codeHash, expiresAt },
      });
    });

    const delivered =
      channel === 'sms'
        ? // In the language of the sign-in page; Arabic when the request didn't say.
          await this.sms.sendLoginOtpCode(user.mobileNumber as string, code, getOrgStore()?.locale ?? 'ar')
        : await this.mailer.sendLoginOtpEmail(user.email, code, 'ar');
    return {
      ...generic,
      // Dev-only reveal, same reasoning/guard as CitizenService.requestOtp:
      // never blocks a local/test run on a real phone or a configured
      // mailer, and never logged.
      devCode: !delivered && this.config.nodeEnv !== 'production' ? code : undefined,
    };
  }

  /** Verifies the code and, on success, issues a session exactly like login(). */
  async verifyLoginOtp(dto: VerifyLoginOtpDto): Promise<SessionContext> {
    const invalid = () =>
      new BadRequestException({ error: { code: 'OTP_INCORRECT', message: 'Incorrect or expired verification code.' } });
    const match = await this.findOtpEligibleUser(dto.identifier);
    if (!match) throw invalid();
    const { user, channel } = match;
    if (channel === 'email' && !this.config.emailOtpEnabled) throw invalid();

    const challenge = await this.tenant.runAsSupervisor((tx) =>
      tx.staffOtpChallenge.findFirst({
        where: { userId: user.id, channel, consumedAt: null },
        orderBy: { createdAt: 'desc' },
      }),
    );
    if (!challenge) throw invalid();
    if (challenge.expiresAt.getTime() < Date.now()) {
      throw new GoneException({ error: { code: 'OTP_EXPIRED', message: 'This verification code has expired.' } });
    }
    if (challenge.attempts >= LOGIN_OTP_MAX_ATTEMPTS) throw invalid();

    const matches = await this.passwords.verify(challenge.codeHash, dto.code);
    const changed = await this.tenant.runAsOrg(user.org.id, (tx) =>
      tx.staffOtpChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: LOGIN_OTP_MAX_ATTEMPTS } },
        data: matches ? { consumedAt: new Date() } : { attempts: { increment: 1 } },
      }),
    );
    if (changed.count !== 1 || !matches) throw invalid();

    // From here on, identical to the tail of login(): reset lockout state,
    // stamp lastLoginAt, populate the request store, audit, issue a session.
    await this.tenant.runAsOrg(user.org.id, (tx) =>
      tx.user.update({ where: { id: user.id }, data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() } }),
    );
    const role = this.roleOf(user.roleId);
    const store = getOrgStore();
    if (store) {
      store.orgId = user.org.id;
      store.actorId = user.id;
      store.role = role.key;
    }
    await this.audit.record({ action: 'login', entityType: 'user', entityId: user.id, entityLabel: user.email, metadata: { via: 'otp', channel } });
    const token = this.tokens.sign({ sub: user.id, orgId: user.org.id, roleKey: role.key, sessionVersion: user.sessionVersion });
    return this.buildSession(user, role, token);
  }

  // `sector` must match an active Target Sector group (UAT GEN-07, client
  // 27 Nov: the same 10 groups as a study's Target Sector, e.g. "Health",
  // "Social Services") or the literal "other" (paired with `purpose` for
  // free text) — never an arbitrary string, so it stays in lockstep with
  // the list System Admin manages under Methodology Configuration.
  private async assertValidSector(sector: string | undefined): Promise<void> {
    if (!sector || sector === 'other') return;
    const valid = (await this.sectors.listActiveTargetSectorNames()).includes(sector);
    if (!valid) {
      throw new BadRequestException({
        error: { code: 'INVALID_SECTOR', message: 'Sector must match an active Target Sector group or "other"' },
      });
    }
  }

  private roleOf(roleId: string): RoleDef {
    const role = ROLE_MATRIX.find((r) => r.id === roleId);
    if (!role) {
      throw new UnauthorizedException({ error: { code: 'INVALID_ROLE', message: 'User role is not recognised' } });
    }
    return role;
  }

  // Folds this user's active PermissionGrants into a copy of their role's
  // static permissions — grants exist only for center_supervisor (enforced
  // in PermissionGrantsService.create), so this is a no-op read for every
  // other role. Clones rather than mutates: `role.permissions` is the same
  // array object shared by every session built from this RoleDef.
  private async withActiveGrants(u: UserWithOrg, role: RoleDef): Promise<ModulePermission[]> {
    if (role.key !== ROLE_KEYS.centerSupervisor) return role.permissions;
    const grants = await this.permissionGrants.listActiveGrantsForUser(u.id);
    if (grants.length === 0) return role.permissions;

    const byModule = new Map<PermissionModule, ModulePermission>(
      role.permissions.map((p) => [p.module, { ...p }]),
    );
    for (const g of grants) {
      const module = g.module as PermissionModule;
      const action = g.action as PermissionAction;
      const existing = byModule.get(module) ?? {
        module, read: false, write: false, create: false, approve: false, export: false, share: false,
      };
      existing[action] = true;
      byModule.set(module, existing);
    }
    return [...byModule.values()];
  }

  private async buildSession(u: UserWithOrg, role: RoleDef, token: string): Promise<SessionContext> {
    const effectiveRole: RoleDef = { ...role, permissions: await this.withActiveGrants(u, role) };
    const user: SessionUser = {
      id: u.id, name: u.name, email: u.email,
      consentedAt: u.consentedAt ? u.consentedAt.toISOString() : null,
      consentedPolicyVersion: u.consentedPolicyVersion,
      // RIO-DATA-001 — the data-sharing consent travels in the session
      // alongside the use policy so the client can tell which of the two (if
      // either) is outstanding without a second round-trip.
      sharingConsentedAt: u.sharingConsentedAt ? u.sharingConsentedAt.toISOString() : null,
      sharingConsentedPolicyVersion: u.sharingConsentedPolicyVersion,
    };
    const organization: SessionOrg = {
      id: u.org.id, name: u.org.name, logoUrl: u.org.logoUrl, region: u.org.region,
      email: u.org.email, sector: u.org.sector, villages: u.org.villages,
      regionId: u.org.regionId,
      governorateIds: (u.org.orgGovernorates ?? []).map((g) => g.governorateId),
      centerIds: (u.org.orgCenters ?? []).map((c) => c.centerId),
      isActive: u.org.isActive, createdAt: u.org.createdAt.toISOString(),
      purpose: u.org.purpose, registrationNumber: u.org.registrationNumber,
    };
    return { token, user, organization, role: effectiveRole, mustChangePassword: u.mustChangePassword };
  }
}
