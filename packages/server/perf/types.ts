export interface Metric {
  id: string;
  label: string;
  unit: string;
  value: number;
  headline: boolean;
  betterIsLower: boolean;
  samples: number[];
  itersPerSample: number;
}

export interface BenchResult {
  meta: {
    schemaVersion: number;
    timestamp: string;
    node: string;
    scale: number;
    runs: number;
    totalEvents: number;
    totalBytes: number;
  };
  metrics: Metric[];
}
