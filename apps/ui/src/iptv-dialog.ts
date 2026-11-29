import { IPTV_PLAYLIST_FILE, IPTV_PLAYLIST_PATH } from "@aceswarm/shared/iptv";
import { dialogShell, h, icon, toast } from "./dom.ts";
import { absoluteUrl, copyText } from "./external-player.ts";
import { ownDeviceOnly } from "./iptv.ts";
import type { Navigator } from "./navigation.ts";

const INTRO =
  "One playlist with every enabled stream, for an IPTV app such as TiviMate or Kodi, or for a player such as VLC.";

const ADDRESS_HINT = [
  "Add it to the app as a playlist from an address, which many apps call an M3U URL.",
  "The app then follows the streams here: each time it loads the playlist again, it gets the ones you added or",
  "enabled, and no longer the ones you removed or disabled.",
].join(" ");

const FILE_HINT = [
  "For an app that only takes a file. The file lists the streams as they are now and doesn't change later:",
  "download it again after you add, remove, enable or disable one.",
].join(" ");

/** What the address says under it when it only means this server on the server itself. */
function ownDeviceHint(host: string): string {
  return `This address only works on this device. For an app on another one, put this device's address on your network in place of "${host}".`;
}

/** And what the file says then: its streams are at the host the page was opened at, as the address is. */
function ownDeviceFileHint(host: string): string {
  return `The streams in the file are at "${host}" too, so the file only works on this device. For another one, open this page at this device's address on your network and download the file there.`;
}

/**
 * IPTV, above Settings in the rail: the playlist of every enabled stream for an IPTV app. Its
 * address is what keeps the app's list of streams up to date, so it comes first, written out to
 * read off the screen where nothing can be copied, such as a TV's browser. The file is the same
 * playlist as it is at that moment.
 */
export class IptvDialog {
  private readonly navigator: Navigator;
  private readonly dialog: HTMLDialogElement;

  constructor(navigator: Navigator) {
    this.navigator = navigator;
    const shell = dialogShell("IPTV playlist", () => {
      this.navigator.back();
    });
    this.dialog = shell.dialog;
    const address = absoluteUrl(IPTV_PLAYLIST_PATH, location.href);
    const host = ownDeviceOnly(location.href);
    const copy = h("button", { className: "button", attrs: { type: "button" } }, [icon("copy"), "Copy address"]);
    copy.addEventListener("click", () => {
      void copyText(address, this.dialog).then((copied) => {
        if (copied) {
          toast("Address copied");
        } else {
          toast("This browser doesn't let the page copy. The address is the one shown here.", "error");
        }
      });
    });
    // A link, so that the browser itself fetches the playlist and saves it, as it saves any file.
    const download = h(
      "a",
      { className: "button", attrs: { href: IPTV_PLAYLIST_PATH, download: IPTV_PLAYLIST_FILE } },
      [icon("download"), "Download file"],
    );
    download.addEventListener("click", () => {
      // The page can't tell whether the browser saved it: a TV's browser may not.
      toast(`Look for "${IPTV_PLAYLIST_FILE}" in your browser's downloads`);
    });
    const addressText = h("div", { className: "setting-text" }, [
      h("span", { className: "row-title", text: "Address" }),
      h("p", { className: "mono iptv-address", text: address }),
      h("p", { className: "muted small", text: ADDRESS_HINT }),
      host !== undefined && h("p", { className: "small caution", text: ownDeviceHint(host) }),
    ]);
    const fileText = h("div", { className: "setting-text" }, [
      h("span", { className: "row-title", text: "File" }),
      h("p", { className: "muted small", text: FILE_HINT }),
      host !== undefined && h("p", { className: "small caution", text: ownDeviceFileHint(host) }),
    ]);
    shell.body.append(
      h("p", { className: "muted", text: INTRO }),
      h("div", { className: "setting" }, [addressText, copy]),
      h("div", { className: "setting" }, [fileText, download]),
    );
  }

  open(): void {
    // Open the layer first: it remembers the focused element, and showModal() moves focus.
    this.navigator.open({
      root: this.dialog,
      close: () => {
        this.dialog.close();
      },
    });
    this.dialog.showModal();
    this.navigator.focusFirst(this.dialog);
  }
}
