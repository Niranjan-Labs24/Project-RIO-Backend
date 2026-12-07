import { UuidParamPipe } from '../../common/pipes/uuid-param.pipe';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { RequirePermission } from '../../common/guards/permission.guard';
import { TypeBoxValidationPipe } from '../../contract/validation.pipe';
import { parseIntParam } from '../../common/http/query.util';
import {
  DeclineOrganizationBody,
  type DeclineOrganizationDto,
  CreateOrganizationBody, SetCatalogDefaultBody, UpdateOrganizationBody, UpdateOrganizationStatusBody,
  type SetCatalogDefaultDto,
} from './organizations.contract';
import { OrganizationsService } from './organizations.service';
import { UsersService } from '../users/users.service';
import { AssignNgoAdminBody, UpdateUserRoleBody, UpdateUserStatusBody, InviteUserBody } from '../users/users.contract';
import type {
  CreateOrganizationPayload, DeclinedOrganization, Organization, OrganizationSummary, UpdateOrganizationPayload, UpdateOrganizationStatusPayload,
} from './organizations.types';
import type {
  AssignNgoAdminPayload, InviteUserPayload, InviteUserResponse, OrgUser, UpdateUserRolePayload, UpdateUserStatusPayload,
} from '../users/users.types';

@Controller('organizations')
export class OrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly users: UsersService,
  ) {}

  // 'current' routes are declared before ':id' so they are matched first.
  @Get('current')
  getCurrent(): Promise<Organization> {
    return this.orgs.getCurrent();
  }

  @Patch('current')
  @RequirePermission('entityTeam', 'write')
  updateCurrent(@Body(new TypeBoxValidationPipe(UpdateOrganizationBody)) body: UpdateOrganizationPayload): Promise<Organization> {
    return this.orgs.updateCurrent(body ?? {});
  }

  // Report Catalog default for this organisation's approved reports.
  @Patch('current/catalog-default')
  @RequirePermission('entityTeam', 'write')
  setCatalogDefault(@Body(new TypeBoxValidationPipe(SetCatalogDefaultBody)) body: SetCatalogDefaultDto): Promise<Organization> {
    return this.orgs.setCatalogDefault(body.visible);
  }

  @Get()
  @RequirePermission('entityTeam', 'read')
  listAll(@Query('limit') limit?: string, @Query('offset') offset?: string): Promise<OrganizationSummary[]> {
    return this.orgs.listAll({ limit: parseIntParam(limit), offset: parseIntParam(offset) });
  }

  // UAT ORG-09 — declined registrations (the "Declined" status filter).
  @Get('declined')
  @RequirePermission('entityTeam', 'read')
  listDeclined(): Promise<DeclinedOrganization[]> {
    return this.orgs.listDeclined();
  }

  @Get(':id')
  @RequirePermission('entityTeam', 'read')
  getById(@Param('id', new UuidParamPipe()) id: string): Promise<OrganizationSummary> {
    return this.orgs.getById(id);
  }

  @Patch(':id/status')
  @RequirePermission('entityTeam', 'write')
  updateStatus(
    @Param('id', new UuidParamPipe()) id: string,
    @Body(new TypeBoxValidationPipe(UpdateOrganizationStatusBody)) body: UpdateOrganizationStatusPayload,
  ): Promise<OrganizationSummary> {
    return this.orgs.updateStatus(id, body);
  }

  // RIO-FR-010 + RIO-RBAC-002 (client-confirmed, governance email): sign-off
  // on new organisation/tenant registration is System Reviewer's approval
  // authority, not System Admin's edit authority — gated on `approve`, not
  // `write`, separate from updateStatus above since this also issues the
  // entity's real temporary password (see OrganizationsService.approve).
  @Patch(':id/approve')
  @RequirePermission('entityTeam', 'approve')
  approve(@Param('id', new UuidParamPipe()) id: string): Promise<OrganizationSummary> {
    return this.orgs.approve(id);
  }

  // UAT ORG-09 (49 items) — same flow and authority as approve.
  @Post(':id/decline')
  @HttpCode(204)
  @RequirePermission('entityTeam', 'approve')
  decline(
    @Param('id', new UuidParamPipe()) id: string,
    @Body(new TypeBoxValidationPipe(DeclineOrganizationBody)) body: DeclineOrganizationDto,
  ): Promise<void> {
    return this.orgs.decline(id, body.reason);
  }

  @Post()
  @RequirePermission('entityTeam', 'create')
  createWithAdmin(@Body(new TypeBoxValidationPipe(CreateOrganizationBody)) body: CreateOrganizationPayload): Promise<Organization> {
    return this.orgs.createWithAdmin(body);
  }

  @Get(':id/users')
  @RequirePermission('entityTeam', 'read')
  listUsersForOrg(
    @Param('id', new UuidParamPipe()) id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<OrgUser[]> {
    return this.users.listForOrg(id, { limit: parseIntParam(limit), offset: parseIntParam(offset) });
  }

  @Get(':id/ngoadmins')
  @RequirePermission('entityTeam', 'read')
  getNgoAdminsForOrg(@Param('id', new UuidParamPipe()) id: string): Promise<OrgUser[]> {
    return this.users.getNgoAdminsForOrg(id);
  }

  @Post(':id/users')
  @RequirePermission('entityTeam', 'write')
  createUserForOrg(
    @Param('id', new UuidParamPipe()) id: string,
    @Body(new TypeBoxValidationPipe(InviteUserBody)) body: InviteUserPayload,
  ): Promise<InviteUserResponse> {
    return this.users.createForOrg({ ...body, organizationId: id });
  }

  @Post(':id/ngoadmins/assign')
  @RequirePermission('entityTeam', 'write')
  assignNgoAdmin(
    @Param('id', new UuidParamPipe()) id: string,
    @Body(new TypeBoxValidationPipe(AssignNgoAdminBody)) body: AssignNgoAdminPayload,
  ): Promise<InviteUserResponse> {
    return this.users.assignNgoAdmin(id, body);
  }

  @Patch(':id/users/:userId/role')
  @RequirePermission('entityTeam', 'write')
  updateUserRole(
    @Param('id', new UuidParamPipe()) id: string,
    @Param('userId', new UuidParamPipe()) userId: string,
    @Body(new TypeBoxValidationPipe(UpdateUserRoleBody)) body: UpdateUserRolePayload,
  ): Promise<OrgUser> {
    return this.users.updateUserRoleForOrg(id, userId, body);
  }

  @Patch(':id/users/:userId/status')
  @RequirePermission('entityTeam', 'write')
  updateUserStatus(
    @Param('id', new UuidParamPipe()) id: string,
    @Param('userId', new UuidParamPipe()) userId: string,
    @Body(new TypeBoxValidationPipe(UpdateUserStatusBody)) body: UpdateUserStatusPayload,
  ): Promise<OrgUser> {
    return this.users.updateUserStatusForOrg(id, userId, body);
  }

  @Post(':id/users/:userId/resend-invite')
  @RequirePermission('entityTeam', 'write')
  resendInvite(
    @Param('id', new UuidParamPipe()) id: string,
    @Param('userId', new UuidParamPipe()) userId: string,
  ): Promise<InviteUserResponse> {
    return this.users.resendInviteForOrg(id, userId);
  }
}
