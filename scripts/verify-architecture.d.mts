export interface ArchitectureViolation {
  rule: string;
  file: string;
  target: string;
  message: string;
}

export interface ArchitectureCheckResult {
  fileCount: number;
  layerEdges: Map<string, number>;
  cycles: string[][];
  violations: ArchitectureViolation[];
}

export function analyzeArchitecture(rootDir?: string): ArchitectureCheckResult;
export function checkArchitectureRules(
  filesMap: Map<string, string>,
  options?: Record<string, unknown>,
): ArchitectureCheckResult;
export function findCircularDependencies(
  adjacency: Map<string, string[]>,
): string[][];
