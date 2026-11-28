/**
 * Owns the lifecycle of object URLs created for exported downloads.
 *
 * A new URL is created on every export; keeping the previous one around would
 * leak the underlying blob until the page unloads. The manager only holds a
 * single active URL: creating a new one (or calling release()) revokes the
 * previous one, and release() on unmount guarantees nothing is left behind.
 */
export class ObjectUrlManager {
  private currentUrl: string | null = null;

  constructor(
    private readonly create: (blob: Blob) => string = (blob) =>
      URL.createObjectURL(blob),
    private readonly revoke: (url: string) => void = (url) =>
      URL.revokeObjectURL(url),
  ) {}

  get url(): string | null {
    return this.currentUrl;
  }

  createUrl(blob: Blob): string {
    this.release();
    this.currentUrl = this.create(blob);
    return this.currentUrl;
  }

  release(): void {
    if (this.currentUrl !== null) {
      this.revoke(this.currentUrl);
      this.currentUrl = null;
    }
  }
}
