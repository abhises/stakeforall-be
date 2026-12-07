/** Members' names: one full name for display, first and last name on the profile. */

/** "Anna Maria Holm" -> first "Anna", last "Maria Holm": the first word is the first name. */
export function splitName(name: string) {
  const [firstName = "", ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(" ") };
}

export const fullName = (firstName: string, lastName: string) => [firstName.trim(), lastName.trim()].filter(Boolean).join(" ");

/** First and last name of a member; members from before the split get theirs from the full name. */
export const namesOf = (m: { name: string; firstName?: string; lastName?: string }) =>
  m.firstName ? { firstName: m.firstName, lastName: m.lastName ?? "" } : splitName(m.name);
