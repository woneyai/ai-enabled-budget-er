function characterGroups() {
  // Older native JS runtimes do not implement Unicode property escapes.
  try {
    return [
      new RegExp("\\p{Uppercase}", "u"),
      new RegExp("\\p{Lowercase}", "u"),
      new RegExp("\\p{Nd}|[^\\p{L}\\p{N}]", "u"),
    ];
  } catch {
    return [/[A-Z]/, /[a-z]/, /[^a-zA-Z]/];
  }
}
const groupsToCheck = characterGroups();

/** Mirror the server's 10–128 code points and two of three character groups.
 * Prior passwords are checked on the server only after validating a reset link.
 */
export function passwordScore(password: string, confirm?: string) {
  const length = Array.from(password).length;
  const sized = length >= 10 && length <= 128;
  const groups = groupsToCheck.filter(group => group.test(password)).length;
  const checks = [
    { id: "length", label: "10–128 characters", ok: sized },
    { id: "groups", label: "At least two groups — uppercase, lowercase, numbers or symbols", ok: groups >= 2 },
  ];
  if (confirm !== undefined) {
    checks.push({ id: "match", label: "Passwords match", ok: !!password && password === confirm });
  }
  return { score: Number(sized) + groups, checks, valid: checks.every(check => check.ok) };
}
