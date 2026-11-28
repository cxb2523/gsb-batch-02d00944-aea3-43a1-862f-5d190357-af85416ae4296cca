import { ObjectUrlManager } from "./ObjectUrlManager";

describe("ObjectUrlManager", () => {
  test("releases the previous URL when a new one is created", () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const manager = new ObjectUrlManager(
      () => {
        const url = `blob:fake/${created.length}`;
        created.push(url);
        return url;
      },
      (url) => revoked.push(url),
    );

    manager.createUrl(new Blob());
    manager.createUrl(new Blob());
    const third = manager.createUrl(new Blob());

    expect(created).toEqual(["blob:fake/0", "blob:fake/1", "blob:fake/2"]);
    expect(revoked).toEqual(["blob:fake/0", "blob:fake/1"]);
    expect(manager.url).toBe(third);
  });

  test("release revokes the active URL and is safe to call repeatedly", () => {
    const revoked: string[] = [];
    const manager = new ObjectUrlManager(
      (blob) => `blob:fake/${blob.size}`,
      (url) => revoked.push(url),
    );

    manager.createUrl(new Blob(["x"]));
    manager.release();
    manager.release();

    expect(revoked).toEqual(["blob:fake/1"]);
    expect(manager.url).toBeNull();
  });

  test("a URL created after release is tracked independently", () => {
    const revoked: string[] = [];
    const manager = new ObjectUrlManager(
      () => `blob:fake/${revoked.length}`,
      (url) => revoked.push(url),
    );

    const first = manager.createUrl(new Blob());
    manager.release();
    const second = manager.createUrl(new Blob());

    expect(first).not.toBe(second);
    expect(manager.url).toBe(second);
    manager.release();
    expect(revoked).toEqual([first, second]);
  });
});
