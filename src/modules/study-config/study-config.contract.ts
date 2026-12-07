import { registerSchema, T, type Static } from '../../contract/typebox';

export const CreateStudyConfigOptionBody = registerSchema(
  'CreateStudyConfigOptionBody',
  T.Object(
    {
      name: T.String({ minLength: 1, maxLength: 100 }),
      // RIO Arabic Localization (Approach 3, Hybrid) — optional so an admin
      // can add the English value first and fill in Arabic afterward.
      nameAr: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      displayOrder: T.Optional(T.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
);
export type CreateStudyConfigOptionDto = Static<typeof CreateStudyConfigOptionBody>;

export const UpdateStudyConfigOptionBody = registerSchema(
  'UpdateStudyConfigOptionBody',
  T.Object(
    {
      name: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      nameAr: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      displayOrder: T.Optional(T.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
);
export type UpdateStudyConfigOptionDto = Static<typeof UpdateStudyConfigOptionBody>;

// UAT STU-05 (24 items) — Study Types also carry an English and Arabic
// description, shown under each option in the Study Type selector. Only the
// Study Type routes take these bodies; the other option lists keep the plain
// ones above and refuse a description. An empty string clears it.
const descriptionFields = {
  description: T.Optional(T.String({ maxLength: 300 })),
  descriptionAr: T.Optional(T.String({ maxLength: 300 })),
};

export const CreateStudyTypeBody = registerSchema(
  'CreateStudyTypeBody',
  T.Object(
    {
      name: T.String({ minLength: 1, maxLength: 100 }),
      nameAr: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      ...descriptionFields,
      displayOrder: T.Optional(T.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
);
export type CreateStudyTypeDto = Static<typeof CreateStudyTypeBody>;

export const UpdateStudyTypeBody = registerSchema(
  'UpdateStudyTypeBody',
  T.Object(
    {
      name: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      nameAr: T.Optional(T.String({ minLength: 1, maxLength: 100 })),
      ...descriptionFields,
      displayOrder: T.Optional(T.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
);
export type UpdateStudyTypeDto = Static<typeof UpdateStudyTypeBody>;
