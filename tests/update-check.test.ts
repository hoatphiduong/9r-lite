import { checkForUpdates } from "../src/server/updateCheck";

const latestSha = "b".repeat(40);
const currentSha = "a".repeat(40);
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  console.log(`ok ${name}`);
};

function mockFetch(compareStatus?: string, latestStatus = 200): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (init?.redirect !== "error") throw new Error("Redirects must be disabled.");
    if (url.hostname !== "api.github.com") throw new Error(`Unexpected host: ${url.hostname}`);
    if (url.pathname.endsWith(`/commits/master`)) {
      return Response.json({
        sha: latestSha,
        html_url: "https://github.com/hoatphiduong/9r-lite/commit/latest",
        commit: { message: "New feature\nDetails", committer: { date: "2026-12-08T12:00:00Z" } },
      }, { status: latestStatus });
    }
    if (compareStatus) return Response.json({ status: compareStatus });
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;
}

const available = await checkForUpdates(currentSha, mockFetch("ahead"));
check("newer upstream commit is detected", available.status === "update_available" && available.latestCommit === latestSha);
if (available.status !== "update_available") throw new Error("Expected an available update.");
check("commit subject is limited to its first line", available.message === "New feature");
check("commit link is constructed from validated SHA", available.commitUrl === `https://github.com/hoatphiduong/9r-lite/commit/${latestSha}`);

const current = await checkForUpdates(latestSha, mockFetch("identical"));
check("identical commit is up to date", current.status === "up_to_date");

const localAhead = await checkForUpdates(latestSha, mockFetch("behind"));
check("local commit ahead of upstream is not presented as update available", localAhead.status === "local_ahead");

const diverged = await checkForUpdates(currentSha, mockFetch("diverged"));
check("diverged history is reported distinctly", diverged.status === "diverged");

let latestOnlyCalls = 0;
const unknown = await checkForUpdates(null, (async (input: string | URL | Request, init?: RequestInit) => {
  latestOnlyCalls++;
  return mockFetch()(input, init);
}) as typeof fetch);
check("missing build SHA reports unknown local build", unknown.status === "unknown_local_build" && latestOnlyCalls === 1);

let rejected = false;
try {
  await checkForUpdates(currentSha, mockFetch("ahead", 503));
} catch {
  rejected = true;
}
check("GitHub errors fail the check", rejected);

let compareCalls = 0;
const invalidLocal = await checkForUpdates("invalid-sha", (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (init?.redirect !== "error") throw new Error("Redirects must be disabled.");
  if (url.pathname.endsWith("/commits/master")) {
    return Response.json({ sha: latestSha, commit: { message: "New feature", committer: { date: "2026-12-08T12:00:00Z" } } });
  }
  compareCalls++;
  throw new Error("Invalid local SHA must not be sent to GitHub.");
}) as typeof fetch);
check("invalid local SHA is treated as unknown without a comparison request", invalidLocal.status === "unknown_local_build" && compareCalls === 0);
