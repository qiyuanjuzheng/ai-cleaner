export interface SandboxFixtureInfo {
  sandboxHome: string;
  staleTmpPath: string;
  excludeTargetPath: string;
  sessionFile: string;
  longTitle: string;
  projectName: string;
  safeCustomDir: string;
  blockedRootDir: string;
  sharedDemoSkillDir: string;
  claudeDemoSkillDir: string;
  cursorDemoSkillMountPath: string;
  brokenLinkPath: string;
}

export interface E2EBridgeHandle {
  baseUrl: string;
  fixtureInfo: SandboxFixtureInfo;
  revealedPaths: string[];
  getStderr(): string;
  close(): Promise<void>;
}

export function startE2EBridge(options: {
  repoRoot: string;
  distDir: string;
  stressFileCount?: number;
  setupSandbox?: (sandboxHome: string) => void | Promise<void>;
}): Promise<E2EBridgeHandle>;
