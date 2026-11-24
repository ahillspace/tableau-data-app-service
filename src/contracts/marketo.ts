import { z } from "zod";

export const marketoInstanceOrigin = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (
      u.origin === v &&
      u.protocol === "https:" &&
      !u.port &&
      /^[a-z0-9][a-z0-9-]*\.mktorest\.com$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}, "Use the exact Marketo REST instance origin from Admin Web Services");

export const marketoTokenMapping = { accessToken: ["access_token"], expiresIn: ["expires_in"] };
