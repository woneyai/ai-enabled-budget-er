import type { passwordScore } from "@woney/api-client";
import styles from "./SignIn.module.css";

export function PasswordChecks({ checks }: Pick<ReturnType<typeof passwordScore>, "checks">) {
  return (
    <ul id="password-checks" aria-label="Password requirements" aria-live="polite" className={styles.checks}>
      {checks.map(({ id, label, ok }) => (
        <li key={id} data-met={ok}>
          <svg width="15" height="15" viewBox="0 0 16 16" role="img" aria-label={ok ? "Met" : "Needed"}>
            <circle cx="8" cy="8" r="7" fill={ok ? "currentColor" : "none"} stroke="currentColor" />
            {ok && <path d="m4.5 8 2.2 2.3 4.9-5" stroke="#fff" strokeWidth="1.7" fill="none" />}
          </svg>
          {label}
        </li>
      ))}
    </ul>
  );
}
