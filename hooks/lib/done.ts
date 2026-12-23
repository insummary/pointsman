// How a task is known to be finished: its tests passed after the last edit, or it was committed.

const TEST = new RegExp(
  String.raw`(^|[\s;&|(])(` +
    [
      String.raw`pytest`,
      String.raw`python3? -m (pytest|unittest)`,
      String.raw`go test`,
      String.raw`cargo (test|nextest)`,
      String.raw`(npm|pnpm|yarn|bun) (run )?test`,
      String.raw`npx (vitest|jest|mocha)`,
      String.raw`vitest`,
      String.raw`jest`,
      String.raw`mocha`,
      String.raw`deno test`,
      String.raw`rspec`,
      String.raw`phpunit`,
      String.raw`mix test`,
      String.raw`dotnet test`,
      String.raw`\.?/?gradlew? test`,
      String.raw`mvn test`,
      String.raw`make (test|check)`,
      String.raw`swift test`,
      String.raw`ctest`,
      String.raw`claude plugin test`,
    ].join('|') +
    // The runner must end at a word gap, so `cat pytest.ini` is not a test run.
    String.raw`)(?=$|[\s;&|)])`,
)
const COMMIT = /(^|[\s;&|(])git\s+(-C\s+\S+\s+)?commit(?=$|[\s;&|)])/
// A nonzero count only: "Found 0 errors" and "0 failed" are passing runs.
const FAILED_TEXT = /\b[1-9]\d* (failed|failing|errors?)\b|^FAIL\b|\bFAILED\b|\bTests? failed\b/m

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

export function isTestCommand(command: string): boolean {
  return TEST.test(command)
}

export function isCommitCommand(command: string): boolean {
  return COMMIT.test(command)
}

/** A test run's outcome from the tool's own error flag and its output. */
export function testPassed(isError: boolean, text: string): boolean {
  if (isError) return false
  return !FAILED_TEXT.test(text)
}

export type WorkState = {
  edits: number
  lastEditAt: number | undefined
  lastPassAt: number | undefined
  lastFailAt: number | undefined
  committed: boolean
}

export function emptyWork(): WorkState {
  return {
    edits: 0,
    lastEditAt: undefined,
    lastPassAt: undefined,
    lastFailAt: undefined,
    committed: false,
  }
}

/** Tests passed after the last edit, and at least one edit was made in the task. */
export function passedAfterLastEdit(w: WorkState): boolean {
  return w.edits > 0 && w.lastPassAt !== undefined && (w.lastEditAt === undefined || w.lastPassAt > w.lastEditAt) &&
    (w.lastFailAt === undefined || w.lastPassAt > w.lastFailAt)
}
