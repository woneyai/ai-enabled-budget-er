import Link from "next/link";
import brand from "../../../brand/woney.json";

export function WoneyLogo() {
  return <svg viewBox={brand.viewBox} width="4.125em" height="1.0625em" fill="currentColor" aria-hidden="true">
    <path d={brand.mark} transform={brand.markTransform} />
    <path d={brand.letters} />
  </svg>;
}

export function Wordmark({ href = "/" }: {href?: string}) {
  return <Link href={href} className="wordmark" aria-label="Woney home">
    <WoneyLogo />
  </Link>;
}
