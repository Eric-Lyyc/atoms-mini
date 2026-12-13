import type { Project } from './storage';
import type { DataValue } from './previewRuntime';

export const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const WORKSPACE_REQUEST_LIMIT = 4 * 1024 * 1024;
export const PUBLISH_REQUEST_LIMIT = 768 * 1024;
export const PUBLISH_SOURCE_LIMIT = 96 * 1024;
export const PUBLISH_TITLE_LIMIT = 100;

export interface WorkspaceRevision {
  revision: number;
  mutationId: string;
}

export interface WorkspaceProject extends WorkspaceRevision {
  project: Project;
}

export interface WorkspaceWrite extends WorkspaceProject {
  baseRevision: number;
}

export interface WorkspaceProjectSummary extends WorkspaceRevision {
  id: string;
}

export interface WorkspaceProjectList {
  projects: WorkspaceProjectSummary[];
  cursor: string | null;
}

export interface WorkSnapshot {
  title: string;
  html: string;
  data: DataValue;
}

export interface PublicWork {
  id: string;
  title: string;
}

export interface PublicWorkList {
  works: PublicWork[];
  cursor: string | null;
}
