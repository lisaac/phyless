import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { ImageRef } from "./ImageRef";
import { ImageLink } from "./Inspect";

afterEach(cleanup);

describe("ImageRef", () => {
  it("spells out the registry for registry and unknown sources", () => {
    for (const source of ["registry", undefined] as const) {
      const view = render(() => <ImageRef image="nginx:1.27" source={source} />);
      expect(view.container.textContent).toBe("docker.io/library/nginx:1.27");
      cleanup();
    }
  });

  it("shows a local or built image as named, with a chip", () => {
    let view = render(() => <ImageRef image="someuser/app" source="local" />);
    expect(view.container.textContent).toBe("someuser/app · 本地镜像");
    expect(view.container.textContent).not.toContain("docker.io");
    cleanup();
    view = render(() => <ImageRef image="media-app" source="build" />);
    expect(view.getByText("本地构建")).toBeTruthy();
    expect(view.container.textContent).not.toContain("docker.io");
  });

  it("ImageLink full mode passes the source through", () => {
    const view = render(() => <ImageLink full label="myapp:dev" source="local" />);
    expect(view.container.textContent).toContain("myapp:dev");
    expect(view.container.textContent).toContain("本地镜像");
    expect(view.container.textContent).not.toContain("docker.io");
  });

  it("ImageLink puts the chip after the short id", () => {
    const view = render(() => <ImageLink full id="sha256:333333333333abcd" label="myapp:dev" source="local" />);
    expect(view.container.textContent).toBe("myapp:dev333333333333· 本地镜像");
  });
});
