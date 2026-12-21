import { ChildProcess } from "node:child_process";

/**
 * A stand-in for a spawned ffmpeg: a real `ChildProcess` that was never spawned, so the code under
 * test gets the class it expects, not an object cast to look like one. It has no streams, no `pid`
 * and a `kill` that would signal nothing: a test gives it the parts it needs with `Object.assign`,
 * and ends it by emitting "exit".
 */
export function fakeChildProcess(): ChildProcess {
  return new ChildProcess();
}
