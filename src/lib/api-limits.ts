// The file stays in src/ and ships from there (package.json `files`): the build compiles TypeScript only, and this path
// reaches it from src/lib and from build/lib alike.
import limits from "../../src/lib/api-limits.json";

/** One limit: at most `max` calls in `seconds` per Hub address, and where the number comes from. */
export interface ApiLimit {
  /** Calls allowed in the window. */
  max: number;
  /** The window in seconds. */
  seconds: number;
  /** Each Hub address has its own window. */
  per: "host";
  /** The place in the source the number comes from. */
  source: string;
}

/** One counterpart and its limits. */
export interface ApiCounterpart {
  /** What it is. */
  name: string;
  /** Which calls belong to it — read by the inventory suites, which count every call against the limits. */
  match: { network: "private"; kind: "http"; method?: string; pathPattern: string };
  /** Its limits. */
  limits: ApiLimit[];
}

/** The logins at a Hub. */
export const HUB_SIGN_IN = "Beszel Hub sign-in";
/** Every request to a Hub, the logins included. */
export const HUB_API = "Beszel Hub API";

/** Every counterpart the adapter calls, defined in ONE place: `api-limits.json`. */
export const API_COUNTERPARTS: readonly ApiCounterpart[] = limits.counterparts as ApiCounterpart[];
