/**
 * Super Admin Utility Functions
 * 
 * Determines if a user is a super admin based on their email address.
 * Super admins are defined via the SUPER_ADMINS environment variable.
 */

const foldCapitals = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * Check if an email address belongs to a super admin
 * @param email - The email address to check (can be null)
 * @returns true if the email is in the SUPER_ADMINS list, false otherwise
 */
export function isSuperAdmin(email: string | null): boolean {
  if (!email) {
    return false;
  }

  const superAdminsEnv = process.env.SUPER_ADMINS;
  if (!superAdminsEnv) {
    return false;
  }

  // Parse comma-separated list, trim whitespace, and fold capitals for comparison
  const superAdminEmails = superAdminsEnv
    .split(',')
    .map((email) => foldCapitals(email.trim()))
    .filter((email) => email.length > 0);

  // Only A to Z are folded, and nothing is trimmed off the account's address
  return superAdminEmails.includes(foldCapitals(email));
}

