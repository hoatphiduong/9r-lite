export type UpdateCheck =
  | { status: "check_failed" }
  | {
      status: "update_available" | "up_to_date" | "unknown_local_build" | "local_ahead" | "diverged";
      currentCommit: string | null;
      latestCommit: string;
      message: string;
      committedAt: string;
      commitUrl: string;
    };

type Commit = {
  sha?: unknown;
  commit?: { message?: unknown; committer?: { date?: unknown } };
};

const REPOSITORY = "hoatphiduong/9r-lite";
const BRANCH = "master";
const API = "https://api.github.com";
const headers = {
  accept: "application/vnd.github+json",
  "user-agent": "9deep-seek-update-checker",
  "x-github-api-version": "2022-11-28",
};

async function githubJson(url: string, fetcher: typeof fetch) {
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error("GitHub update check failed.");
  return response.json() as Promise<any>;
}

export async function checkForUpdates(currentCommit: string | null, fetcher: typeof fetch = fetch): Promise<UpdateCheck> {
  const latest = (await githubJson(`${API}/repos/${REPOSITORY}/commits/${BRANCH}`, fetcher)) as Commit;
  if (
    typeof latest.sha !== "string" ||
    !/^[a-f0-9]{40}$/i.test(latest.sha) ||
    typeof latest.commit?.message !== "string" ||
    typeof latest.commit?.committer?.date !== "string" ||
    Number.isNaN(Date.parse(latest.commit.committer.date))
  ) {
    throw new Error("GitHub returned invalid commit metadata.");
  }

  const current = currentCommit && /^[a-f0-9]{40}$/i.test(currentCommit) ? currentCommit.toLowerCase() : null;
  let status: UpdateCheck["status"] = "unknown_local_build";
  if (current) {
    const compare = await githubJson(
      `${API}/repos/${REPOSITORY}/compare/${current}...${BRANCH}`,
      fetcher
    );
    if (!new Set(["ahead", "behind", "identical", "diverged"]).has(compare?.status)) {
      throw new Error("GitHub returned an invalid comparison status.");
    }
    status = compare.status === "ahead"
      ? "update_available"
      : compare.status === "identical"
        ? "up_to_date"
        : compare.status === "behind"
          ? "local_ahead"
          : "diverged";
  }

  return {
    status,
    currentCommit: current,
    latestCommit: latest.sha.toLowerCase(),
    message: latest.commit.message.split("\n", 1)[0].slice(0, 240),
    committedAt: latest.commit.committer.date,
    commitUrl: `https://github.com/${REPOSITORY}/commit/${latest.sha.toLowerCase()}`,
  };
}
