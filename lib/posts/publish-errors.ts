/**
 * What an error met while publishing means: what to keep of it, and whether
 * trying again could help.
 */
import { MetaApiError } from "@/lib/meta/client";

/** Something OpenReply itself found wrong, in words for the person. */
export class PublishProblem extends Error {
  constructor(
    message: string,
    public subcode?: number
  ) {
    super(message);
    this.name = "PublishProblem";
  }
}

// Meta's published subcodes for faults that pass: server error, download
// timeout, publish failure, media not ready, container creation failure.
const TEMPORARY_SUBCODES = new Set([2207001, 2207003, 2207008, 2207027, 2207032]);
// Retrying these can make things worse: daily limit, restricted account, spam.
const FINAL_SUBCODES = new Set([2207042, 2207050, 2207051]);
// Rate limits, permission and login. Instagram marks some of them transient,
// but not on the scale of a retry in minutes.
const FINAL_CODES = new Set([4, 10, 17, 32, 190, 200, 368, 613]);
// Instagram uses these for faults of its own, and has been seen to do what was
// asked all the same, so they do not prove that nothing happened.
const VAGUE_CODES = new Set([-2, -1, 1, 2]);

const RECONNECT_CODES = new Set([10, 190, 200]);

/** Whether the account has to be connected again before it can publish. */
export function needsReconnect(code: number | null) {
  return code !== null && RECONNECT_CODES.has(code);
}

export function isTemporary(error: unknown): boolean {
  if (error instanceof PublishProblem) {
    return error.subcode !== undefined && TEMPORARY_SUBCODES.has(error.subcode);
  }
  // No answer, or one that was not Instagram's.
  if (!(error instanceof MetaApiError) || !error.details) return true;
  const { code, subcode, transient } = error.details;
  if (subcode !== undefined && TEMPORARY_SUBCODES.has(subcode)) return true;
  if (FINAL_CODES.has(code) || (subcode !== undefined && FINAL_SUBCODES.has(subcode))) return false;
  return transient || (subcode === undefined && VAGUE_CODES.has(code));
}

/** Whether Instagram described the error, rather than the answer being lost. */
export function isAnswer(error: unknown): boolean {
  return error instanceof MetaApiError && error.details !== undefined;
}

/** Whether the error alone proves that Instagram did not do what was asked. */
export function isClearRefusal(error: unknown): boolean {
  if (!(error instanceof MetaApiError) || !error.details) return false;
  return error.details.status < 500 && !VAGUE_CODES.has(error.details.code);
}

/** The parts of an error kept with the attempt. */
export function describeError(error: unknown) {
  const blank = { code: null, subcode: null, title: null, detail: null, traceId: null };
  if (error instanceof MetaApiError && error.details) {
    const { code, subcode, title, userMessage, message, traceId } = error.details;
    return {
      code,
      subcode: subcode ?? null,
      title: title ?? null,
      message: userMessage ?? message ?? "Instagram gave no reason",
      detail: (userMessage && message) || null,
      traceId: traceId ?? null,
    };
  }
  if (error instanceof PublishProblem) {
    return { ...blank, subcode: error.subcode ?? null, message: error.message };
  }
  return {
    ...blank,
    message: "Instagram did not answer, or the answer could not be read",
    detail: error instanceof Error ? error.message : String(error),
  };
}
