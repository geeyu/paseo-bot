/**
 * Leaf type definitions for outbound media, archive, report, and gallery publishing.
 *
 * Kept strictly free of HTTP server or channel imports so `callback-server`,
 * `callback-media`, `image-studio`, `image-subagent`, `stream-relay`, and
 * `media/markdown-images` form a clean acyclic dependency graph.
 */
import type { GalleryBundleSpec } from "../image-gallery.ts";

export interface PublishedMedia {
  id: string;
  filename: string;
  url: string;
  contentType: string;
  size: number;
  expiresAt: number;
}

export interface PublishedArchive extends PublishedMedia {
  downloadName: string;
  fileCount: number;
}

export interface ArchiveFileSource {
  localPath: string;
  entryName?: string;
}

export interface PublishedReport {
  id: string;
  url: string;
  title: string;
  expiresAt: number;
}

export interface MediaPublisher {
  readonly active: boolean;
  publishFile(localPath: string): Promise<PublishedMedia | null>;
  publishDataUri(dataUri: string): Promise<PublishedMedia | null>;
  publishArchive?(
    files: readonly (string | ArchiveFileSource)[],
    options?: { name?: string },
  ): Promise<PublishedArchive | null>;
  publishReport?(
    html: string,
    options?: { title?: string; slug?: string; ttlMs?: number },
  ): Promise<PublishedReport | null>;
  registerGalleryBundle?(
    spec: GalleryBundleSpec,
    ttlMs?: number,
  ): { id: string; url: string; expiresAt: number } | null;
}
