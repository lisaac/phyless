import { describe, it, expect } from "vitest";
import { emptyForm, formToPayload, formToRunCmd, parseRun, parseRunIntoForm, validateForm, type CreateForm } from "./containerForm";

describe("formToPayload", () => {
  it("interprets Docker memory units as bytes by default", () => {
    for (const [value, mb] of [["268435456", "256"], ["256m", "256"], ["1g", "1024"], ["1024k", "1"], ["1048576b", "1"]]) {
      expect(parseRunIntoForm(`docker run --memory ${value} alpine`).memory).toBe(mb);
    }
    expect(parseRunIntoForm("docker run --memory-swap -1 alpine").memory_swap).toBe("-1");
    expect(parseRunIntoForm("docker run --memory-swap 536870912 alpine").memory_swap).toBe("512");
  });
  it("splits env/labels and converts memory MB to bytes", () => {
    const f = emptyForm();
    f.name = "web";
    f.image = "nginx";
    f.env = "A=1\nB=2";
    f.labels = "team=infra";
    f.memory = "256";
    const p = formToPayload(f);
    expect(p.name).toBe("web");
    expect(p.env).toEqual(["A=1", "B=2"]);
    expect(p.labels).toEqual({ team: "infra" });
    expect(p.memory).toBe(256 * 1024 * 1024);
  });
  it("omits empty optional fields", () => {
    const f = emptyForm();
    f.image = "nginx";
    const p = formToPayload(f);
    expect(p.image).toBe("nginx");
    expect("memory" in p).toBe(false);
    expect("env" in p).toBe(false);
  });
});

describe("parseRun strict check", () => {
  const errs = (cmd: string) => parseRun(cmd).errors;

  it("accepts commands the form can carry exactly", () => {
    const { form, errors } = parseRun(`docker run -dit --rm --name web --net=host -p8080:80 -p 443:443/udp \\
      -e "GREETING=hello world" -e A=1 -v data:/data --label team=infra --restart unless-stopped \\
      -m 256m --memory-swap -1 --cpu-shares 512 --log-driver json-file --log-opt max-size=10m \\
      --entrypoint '' nginx:1.27 nginx -g 'daemon off;'`);
    expect(errors).toEqual([]);
    expect(form).toMatchObject({
      name: "web", network_mode: "host", ports: "8080:80\n443:443/udp", env: "GREETING=hello world\nA=1",
      binds: "data:/data", labels: "team=infra", restart_policy: "unless-stopped", memory: "256", memory_swap: "-1",
      cpu_shares: "512", log_opts: "max-size=10m", entrypoint: [], image: "nginx:1.27", cmd: "nginx,-g,daemon off;",
      interactive: true, tty: true, auto_remove: true,
    });
    expect(errs("docker container run alpine")).toEqual([]);
  });

  it("rejects malformed commands instead of guessing", () => {
    expect(errs("docker rnu nginx")[0]).toContain("docker run");
    expect(errs("docker run --restrat always nginx")).toEqual(["无法识别的参数：--restrat"]);
    expect(errs("docker run -xz nginx")[0]).toContain("-xz");
    expect(errs('docker run -e "A=1 nginx')).toContain("引号未闭合");
    expect(errs("docker run --name")).toEqual(expect.arrayContaining(["--name 缺少参数值", "缺少镜像名称"]));
    expect(errs("docker run -d")).toEqual(["缺少镜像名称"]);
    expect(errs("docker run -m lots nginx")[0]).toContain("--memory");
    expect(errs("docker run --cpu-shares 1.5 nginx")[0]).toContain("--cpu-shares");
    expect(errs("docker run --pull sometimes nginx")[0]).toContain("--pull");
    expect(errs("docker run --label nokv nginx")[0]).toContain("--label");
    expect(errs("docker run alpine echo a,b")[0]).toContain("逗号");
  });

  it("refuses real docker flags the form would drop", () => {
    const [e] = errs("docker run --ulimit nofile=1024 --shm-size=1g --oom-kill-disable --shm-size 2g nginx");
    expect(e).toContain("--ulimit --shm-size --oom-kill-disable");
    // The flag's value is consumed, not mistaken for the image.
    expect(parseRun("docker run --ulimit nofile=1024 nginx").form.image).toBe("nginx");
  });

  it("round-trips every command the form generates", () => {
    const f: CreateForm = {
      ...emptyForm(), name: "web", image: "nginx", cmd: "nginx,-g,daemon off;", entrypoint: ["/bin/sh"],
      env: "A=1\nB=two words", ports: "80:80", binds: "/srv:/srv", hostname: "h", working_dir: "/app", user: "1000",
      dns: "1.1.1.1", devices: "/dev/fuse", tmpfs: "/tmp", cap_add: "NET_ADMIN", cap_drop: "MKNOD",
      privileged: true, readonly_rootfs: true, publish_all: true, interactive: true, tty: true, auto_remove: true,
      init: true, no_healthcheck: true, memory: "256", memory_swap: "-1", cpu_quota: "50000", cpu_period: "100000",
      cpu_shares: "512", sysctls: "net.core.somaxconn=1024", labels: "a=b c", log_driver: "json-file",
      log_opts: "max-size=10m", pull_policy: "always",
    };
    const { form, errors } = parseRun(formToRunCmd(f));
    expect(errors).toEqual([]);
    expect(formToPayload({ ...emptyForm(), ...form })).toEqual(formToPayload(f));
  });
});

describe("validateForm", () => {
  it("rejects numbers and key=value lines that would be silently dropped", () => {
    expect(validateForm({ ...emptyForm(), image: "nginx" })).toEqual([]);
    expect(validateForm({ ...emptyForm(), image: "nginx", memory_swap: "-1" })).toEqual([]);
    expect(validateForm(emptyForm())).toEqual(["请填写镜像名称"]);
    const e = validateForm({ ...emptyForm(), image: "nginx", memory: "abc", cpu_shares: "-5", labels: "ok=1\nbroken" });
    expect(e).toHaveLength(3);
  });
});
