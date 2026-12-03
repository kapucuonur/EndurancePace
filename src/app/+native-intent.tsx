/**
 * On Android the Huawei OAuth return (endurancepace://huawei?status=...) reaches both
 * WebBrowser.openAuthSessionAsync and the router; routing it too would push a second
 * /huawei screen. Returning null keeps the app where it is (expo-router: no redirect).
 * A cold start (app killed while in the browser) still routes, so /huawei redeems the
 * claim from its own query params.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  // `path` may be a full URL or a bare path; regex, as RN's URL lacks `hostname`.
  if (!initial && /^(?:endurancepace:\/\/|\/)?huawei\/?\?(?:.*&)?status=/.test(path))
    return null;
  return path;
}
