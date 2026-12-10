// zh: the default locale, bundled statically; source of every key's type.
import common from "./common";
import nav from "./nav";
import auth from "./auth";
import container from "./container";
import image from "./image";
import compose from "./compose";
import network from "./network";
import volume from "./volume";
import overview from "./overview";
import events from "./events";
import settings from "./settings";
import podman from "./podman";
import config from "./config";
import task from "./task";
import audit from "./audit";
import files from "./files";
import pull from "./pull";
import shared from "./shared";
// TODO(P1): add `errors` (zh error templates generated from Go) once generated/errorCodes.ts exists.

export default {
  common,
  nav,
  auth,
  container,
  image,
  compose,
  network,
  volume,
  overview,
  events,
  settings,
  podman,
  config,
  task,
  audit,
  files,
  pull,
  shared,
} as const;
