// The parts of the D1 and R2 bindings this package calls, declared here so a site
// needs no Cloudflare type package to install it. A Worker's real bindings satisfy
// these, and so do Miniflare's in the tests.

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Like {
  prepare(sql: string): D1Statement;
  batch<T = Record<string, unknown>>(statements: D1Statement[]): Promise<Array<{ results: T[] }>>;
}

export interface R2UploadedPartLike {
  partNumber: number;
  etag: string;
}

interface R2MultipartLike {
  uploadPart(partNumber: number, value: Uint8Array): Promise<R2UploadedPartLike>;
  complete(parts: R2UploadedPartLike[]): Promise<unknown>;
  abort(): Promise<void>;
}

export interface R2Like {
  put(
    key: string,
    value: string | Uint8Array,
    // sha256 (hex) makes R2 refuse the upload unless the bytes it received hash to it.
    // onlyIf makes an R2 binding write only when the object is as read (etagMatches) or absent (etagDoesNotMatch "*"), and
    // answer null when it is not. A bucket that ignores it writes anyway.
    options?: {
      httpMetadata?: { contentType?: string };
      sha256?: string;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ): Promise<unknown>;
  // arrayBuffer is what a gzip object (a dump written with `compress`) is read through.
  get(key: string): Promise<{
    text(): Promise<string>;
    arrayBuffer?(): Promise<ArrayBuffer>;
    etag?: string;
  } | null>;
  // `delimiter` groups the keys under each next "/" into delimitedPrefixes, so a listing can name the runs without
  // reading every key in them. An R2 binding does this; a bucket that answers without delimitedPrefixes is listed whole.
  list(options: { prefix?: string; cursor?: string; delimiter?: string }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
    delimitedPrefixes?: string[];
  }>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartLike>;
}

// The parts of an R2 binding a file backup calls, on the source bucket and the backup bucket.
// A body is passed from the source's get straight to the backup's put, so it streams.
export interface R2HttpMetadataLike {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export interface R2ObjectLike {
  key: string;
  etag: string;
  size: number;
  httpMetadata?: R2HttpMetadataLike;
  customMetadata?: Record<string, string>;
}

export interface R2FilesLike {
  list(options: {
    prefix?: string;
    cursor?: string;
    startAfter?: string;
    include?: Array<"httpMetadata" | "customMetadata">;
  }): Promise<{ objects: R2ObjectLike[]; truncated: boolean; cursor?: string }>;
  get(key: string): Promise<(R2ObjectLike & { body: unknown; text(): Promise<string> }) | null>;
  put(
    key: string,
    value: unknown,
    options?: { httpMetadata?: R2HttpMetadataLike; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}
