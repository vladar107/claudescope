export interface KeptLinkFailure {
  connectorId: string;
  /** The code of the system error, such as EXDEV for another disk. */
  reason: string;
  /** Absent when no file of the agent's source folder can be linked. */
  files?: number;
}

/** Sessions that stay readable after their agent deleted them. */
export interface KeptResponse {
  enabled: boolean;
  sessions: number;
  /** Used by files that the agent has deleted. */
  usedBytes: number;
  /** Transcripts that still wait for their link. */
  waiting: number;
  failures: KeptLinkFailure[];
}
