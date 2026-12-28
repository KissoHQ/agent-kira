import { describe, expect, it } from "vitest";

import { loadWebEnv } from "./config.ts";

const required = {
  APP_DATABASE_URL: "postgresql://request_agent_app:secret@127.0.0.1:5433/request_agent",
};

const linkOriginAt = (origin: string) =>
  loadWebEnv({ ...required, WEB_PUBLIC_ORIGIN: origin }).linkOrigin;

describe("loadWebEnv", () => {
  it("listens on this machine and trusts no proxy by default", () => {
    for (const env of [required, { ...required, WEB_TRUST_PROXY: "", WEB_TIME_ZONE: "" }]) {
      expect(loadWebEnv(env)).toMatchObject({
        WEB_HOST: "127.0.0.1",
        WEB_PORT: 4112,
        WEB_TRUST_PROXY: false,
        WEB_TIME_ZONE: "Europe/Paris",
      });
    }
  });

  it("reads how long the attached files are kept, 7 days unless set", () => {
    expect(loadWebEnv(required).ATTACHMENT_RETENTION_DAYS).toBe(7);
    expect(
      loadWebEnv({ ...required, ATTACHMENT_RETENTION_DAYS: "" }).ATTACHMENT_RETENTION_DAYS,
    ).toBe(7);
    expect(
      loadWebEnv({ ...required, ATTACHMENT_RETENTION_DAYS: "90" }).ATTACHMENT_RETENTION_DAYS,
    ).toBe(90);
    expect(() => loadWebEnv({ ...required, ATTACHMENT_RETENTION_DAYS: "0" })).toThrow(
      /ATTACHMENT_RETENTION_DAYS/,
    );
  });

  it("reads an empty address or port as not set", () => {
    expect(loadWebEnv({ ...required, WEB_HOST: "", WEB_PORT: "" })).toMatchObject({
      WEB_HOST: "127.0.0.1",
      WEB_PORT: 4112,
    });
    expect(loadWebEnv({ ...required, WEB_PORT: "8080" }).WEB_PORT).toBe(8080);
  });

  it("reads the public origin of the interface, and refuses one with a path", () => {
    expect(
      loadWebEnv({ ...required, WEB_PUBLIC_ORIGIN: "https://kira.example.com" }).WEB_PUBLIC_ORIGIN,
    ).toBe("https://kira.example.com");
    expect(loadWebEnv({ ...required, WEB_PUBLIC_ORIGIN: "" }).WEB_PUBLIC_ORIGIN).toBeUndefined();
    for (const wrong of ["https://kira.example.com/app", "kira.example.com"]) {
      expect(() => loadWebEnv({ ...required, WEB_PUBLIC_ORIGIN: wrong })).toThrow(
        /WEB_PUBLIC_ORIGIN/,
      );
    }
  });

  it("trusts the proxy only when asked", () => {
    expect(loadWebEnv({ ...required, WEB_TRUST_PROXY: "true" }).WEB_TRUST_PROXY).toBe(true);
    expect(() => loadWebEnv({ ...required, WEB_TRUST_PROXY: "maybe" })).toThrow(/WEB_TRUST_PROXY/);
  });

  const mail = {
    ...required,
    WEB_SMTP_HOST: "smtp.gmail.com",
    WEB_SMTP_USER: "kira@team.example",
    WEB_SMTP_PASSWORD: "app-password",
    WEB_PUBLIC_ORIGIN: "https://kira.example.com",
  };

  it("sends no email without a mailbox, as with settings left empty", () => {
    expect(loadWebEnv(required).accountMail).toBeUndefined();
    expect(loadWebEnv({ ...required, WEB_SMTP_HOST: "" }).accountMail).toBeUndefined();
  });

  it("reads the mailbox of the accounts, over TLS from its own address by default", () => {
    expect(loadWebEnv(mail).accountMail).toEqual({
      host: "smtp.gmail.com",
      port: 465,
      user: "kira@team.example",
      password: "app-password",
      from: "kira@team.example",
      allowClear: false,
      origin: "https://kira.example.com",
    });
    const other = { WEB_SMTP_PORT: "587", WEB_SMTP_FROM: "no-reply@team.example" };
    expect(loadWebEnv({ ...mail, ...other }).accountMail).toMatchObject({
      port: 587,
      from: "no-reply@team.example",
    });
    expect(loadWebEnv({ ...mail, WEB_SMTP_HOST: "127.0.0.1" }).accountMail?.allowClear).toBe(true);
  });

  it.each(["WEB_SMTP_HOST", "WEB_SMTP_USER", "WEB_SMTP_PASSWORD", "WEB_PUBLIC_ORIGIN"])(
    "refuses a mailbox without %s, and names it",
    (name) => {
      expect(() => loadWebEnv({ ...mail, [name]: "" })).toThrow(new RegExp(name));
    },
  );

  it("refuses links that would not be private, and a sender that is not an address", () => {
    const clear = { ...mail, WEB_PUBLIC_ORIGIN: "http://kira.example.com" };
    expect(() => loadWebEnv(clear)).toThrow(/https/);
    expect(() => loadWebEnv({ ...mail, WEB_SMTP_USER: "kira" })).toThrow(/WEB_SMTP_FROM/);
  });

  it("sends links from a mailbox given in the pages only with an address nobody can listen to", () => {
    expect(linkOriginAt("https://kira.example.com")).toBe("https://kira.example.com");
    expect(linkOriginAt("http://localhost:4112")).toBe("http://localhost:4112");
    expect(linkOriginAt("http://kira.example.com")).toBeUndefined();
    expect(linkOriginAt("")).toBeUndefined();
  });

  it("reads the secret of the keys given in the pages, long enough or not at all", () => {
    expect(loadWebEnv({ ...required, SETTINGS_SECRET: "" }).sealer).toBeUndefined();
    expect(loadWebEnv({ ...required, SETTINGS_SECRET: "s".repeat(32) }).sealer).toBeDefined();
    expect(() => loadWebEnv({ ...required, SETTINGS_SECRET: "short" })).toThrow(/SETTINGS_SECRET/);
  });

  it("reads the email of the first administrator in lower case", () => {
    const named = { ...required, WEB_ADMIN_EMAIL: "Eve.Admin@Team.example" };
    expect(loadWebEnv(named).WEB_ADMIN_EMAIL).toBe("eve.admin@team.example");
    expect(() => loadWebEnv({ ...required, WEB_ADMIN_EMAIL: "eve" })).toThrow(/WEB_ADMIN_EMAIL/);
  });
});
