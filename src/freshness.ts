import { readFile } from "node:fs/promises"
import path from "node:path"
import { isDirty, resolveBase, runtime } from "./herdr"

/** A repo is fetched at most once in this window, however many messages or spawns ask for it. */
export const FRESH_MS = 10 * 60_000
const FETCH_TIMEOUT = 20_000
const INSTALL_TIMEOUT = 10 * 60_000

/** Swappable limit on how long a spawn waits for dependencies before leaving them to the background. */
export const limits = { dependencies: 3_000 }

const message = (error: unknown) => String(error).replace(/^Error: /, "").slice(0, 300)

/** pnpm keeps a copy of the lockfile it installed from; other package managers are never installed for. */
async function pnpmOutdated(root: string) {
  const read = (...file: string[]) => readFile(path.join(root, ...file), "utf8").catch(() => undefined)
  const [wanted, installed] = await Promise.all([read("pnpm-lock.yaml"), read("node_modules", ".pnpm", "lock.yaml")])
  return wanted !== undefined && installed !== undefined && wanted !== installed
}

/** Keeps repos' origin refs, main checkouts and dependencies current without making a spawn wait for more than a fetch. */
export function freshness(cow: string | false, warn: (text: string, error: unknown) => void) {
  const fetched = new Map<string, { at: number; error?: string }>()
  const fetching = new Map<string, Promise<string | undefined>>()
  const updating = new Map<string, Promise<string | undefined>>()
  const installing = new Set<string>()

  /**
   * Fast-forwards the main checkout when it is clean and on the base branch, then reinstalls if its pnpm
   * lockfile changed. Anything else is the user's work in progress and is left alone.
   */
  const update = async (root: string) => {
    const base = await resolveBase(root, ["develop", "master", "main"])
    const branch = (await runtime.exec("git", ["-C", root, "branch", "--show-current"])).trim()
    if (`origin/${branch}` !== base || (await isDirty(root))) return
    await runtime.exec("git", ["-C", root, "merge", "--ff-only", "--quiet", base])
    if (!(await pnpmOutdated(root))) return
    installing.add(root)
    try {
      await runtime.exec("pnpm", ["--dir", root, "install", "--frozen-lockfile"], INSTALL_TIMEOUT)
      if (cow) await runtime.exec(cow, ["warm", root]).catch((error) => warn(`failed to warm dependencies of ${root}`, error))
    } finally {
      installing.delete(root)
    }
  }

  const startUpdate = (root: string) => {
    if (updating.has(root)) return
    const task = update(root)
      .then(
        () => undefined,
        (error: unknown) => {
          warn(`failed to update ${root}`, error)
          return message(error)
        },
      )
      .finally(() => updating.delete(root))
    updating.set(root, task)
  }

  /** Resolves to the error when origin can't be fetched. Joins a fetch already running. */
  const fetch = (root: string, retryFailed = true): Promise<string | undefined> => {
    const running = fetching.get(root)
    if (running) return running
    const last = fetched.get(root)
    if (last && Date.now() - last.at < FRESH_MS && !(last.error && retryFailed)) return Promise.resolve(last.error)
    const task = runtime
      .exec("git", ["-C", root, "fetch", "origin", "--quiet"], FETCH_TIMEOUT)
      .then(
        () => undefined,
        (error: unknown) => {
          warn(`failed to fetch ${root}`, error)
          return message(error)
        },
      )
      .then((error) => {
        fetched.set(root, { at: Date.now(), error })
        fetching.delete(root)
        if (!error) startUpdate(root)
        return error
      })
    fetching.set(root, task)
    return task
  }

  const copy = async (root: string, checkout: string) => {
    // Cloning while an install rewrites node_modules would copy a half-updated tree.
    const failed = await updating.get(root)
    const stale = failed ? `The main checkout could not be updated (${failed}), so dependencies may be outdated.` : ""
    try {
      const result = JSON.parse(await runtime.exec(cow as string, ["--worktree", checkout, "--primary", root, "--json"]))
      if (result.lockfile_status === "diverged") {
        return "The lockfile differs from the main checkout's, so run an install in this worktree."
      }
      return stale
    } catch (error) {
      if (/ENOENT/.test(String(error))) return ""
      warn(`failed to copy dependencies into ${checkout}`, error)
      return `Dependencies were not copied: ${message(error)}`
    }
  }

  return {
    fetch,
    /** Background fetch when the user starts talking to the orchestrator, so a spawn finds origin current. */
    prefetch: (roots: string[]) => void roots.forEach((root) => void fetch(root, false)),
    /** Clones node_modules into a new worktree. Resolves to a note when something is missing or still running. */
    dependencies: async (root: string, checkout: string) => {
      if (!cow) return ""
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<string>((resolve) => {
        timer = setTimeout(
          () =>
            resolve(
              installing.has(root)
                ? "The main checkout is installing updated dependencies; node_modules appears here when that finishes."
                : "Dependencies are still being copied in the background; node_modules appears here shortly.",
            ),
          limits.dependencies,
        )
      })
      return Promise.race([copy(root, checkout), late]).finally(() => clearTimeout(timer))
    },
  }
}
