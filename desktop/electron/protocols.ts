import { protocol } from "electron";
import { MEDIA_DOWNLOAD_SCHEME } from "./media-downloads";
import { MEDIA_PLAYBACK_SCHEME } from "./media-playback-protocol";
import { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache";

import { APP_SCHEME } from "./security";

export const SCREEN_SHARE_PICKER_SCHEME = "tungstn-picker";

export function registerPrivilegedProtocolSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    { scheme: SCREEN_SHARE_PICKER_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } },
    {
      scheme: "mxc",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        bypassCSP: false,
        stream: true,
      },
    },
    {
      scheme: MEDIA_DOWNLOAD_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        bypassCSP: false,
        stream: true,
      },
    },
    {
      scheme: MEDIA_PLAYBACK_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        bypassCSP: false,
        stream: true,
      },
    },
    {
      scheme: MEDIA_THUMBNAIL_CACHE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        bypassCSP: false,
      },
    },
  ]);
}
