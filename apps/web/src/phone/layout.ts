import { useEffect, useState } from "react";

export const PHONE_QUERY = "(max-width: 600px), (pointer: coarse) and (max-height: 500px)";
/** Orientation is distributed into each comma-separated branch (a media query list cannot be parenthesized). */
export const LANDSCAPE_PHONE_QUERY = PHONE_QUERY.split(", ")
  .map((branch) => `${branch} and (orientation: landscape)`)
  .join(", ");

function useMedia(query: string): boolean {
  const supported = typeof window !== "undefined" && typeof window.matchMedia === "function";
  const [matches, setMatches] = useState(() => (supported ? window.matchMedia(query).matches : false));
  useEffect(() => {
    if (!supported) return;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query, supported]);
  return matches;
}

export function useIsPhone(): boolean {
  return useMedia(PHONE_QUERY);
}

export function useIsLandscapePhone(): boolean {
  return useMedia(LANDSCAPE_PHONE_QUERY);
}
