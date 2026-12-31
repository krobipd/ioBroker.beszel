import { API_COUNTERPARTS, HUB_API, HUB_SIGN_IN } from "./api-limits";

describe("api-limits", () => {
  const named = (name: string): (typeof API_COUNTERPARTS)[number] => API_COUNTERPARTS.find(c => c.name === name)!;

  it("declares the Hub's own limits: 10 logins a minute, 300 requests in 10 seconds", () => {
    expect(named(HUB_SIGN_IN).limits).toMatchObject([{ max: 10, seconds: 60, per: "host" }]);
    expect(named(HUB_API).limits).toMatchObject([{ max: 300, seconds: 10, per: "host" }]);
  });

  it("finds the login and every request by their path, also behind a reverse-proxy path", () => {
    const signIn = new RegExp(named(HUB_SIGN_IN).match.pathPattern);
    const api = new RegExp(named(HUB_API).match.pathPattern);
    for (const prefix of ["", "/beszel"]) {
      expect(signIn.test(`${prefix}/api/collections/users/auth-with-password`)).toBe(true);
      expect(signIn.test(`${prefix}/api/collections/systems/records?page=1`)).toBe(false);
      expect(api.test(`${prefix}/api/collections/users/auth-with-password`)).toBe(true);
      expect(api.test(`${prefix}/api/collections/systems/records?page=1`)).toBe(true);
    }
  });
});
