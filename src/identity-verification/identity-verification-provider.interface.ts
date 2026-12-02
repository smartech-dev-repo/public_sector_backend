export const IDENTITY_VERIFICATION_PROVIDERS = Symbol('IDENTITY_VERIFICATION_PROVIDERS');

export interface IdentityLookupResult {
  firstName: string;
  lastName: string;
  dateOfBirth: string | null;
  phoneNumber: string | null;
  /**
   * The ID photo, base64. Null when the provider gives none (Adhere's BVN lookup, for one):
   * the face match then compares against the photos that exist.
   */
  photoBase64: string | null;
  gender: string | null;
  stateOfOrigin: string | null;
  lgaOfOrigin: string | null;
  stateOfResidence: string | null;
  lgaOfResidence: string | null;
  maritalStatus: string | null;
  address: string | null;
  city: string | null;
}

/**
 * Resolves with the person, or throws IdentityNotFoundError (no record) or
 * IdentityProviderUnavailableError (the provider couldn't answer). See identity-lookup-errors.ts.
 */
export interface IdentityVerificationProvider {
  readonly name: string;
  lookupBvn(bvn: string): Promise<IdentityLookupResult>;
  lookupNin(nin: string): Promise<IdentityLookupResult>;
}
