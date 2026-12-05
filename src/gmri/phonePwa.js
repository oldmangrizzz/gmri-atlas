/**
 * Point the installed PWA at Atlas voice on a phone, so a home-screen icon
 * opens the Listen / Hey Atlas loop (phone mic in, TTS out over A2DP).
 * @module gmri/phonePwa
 */

export const ATLAS_PHONE_MANIFEST = '/gmri-atlas.webmanifest';
export const ATLAS_PHONE_START =
  '/?gmri=atlas&gmri_voice=local&gmri_laya=/api/gmri';

export function installAtlasPhoneManifest(doc = globalThis.document) {
  if (!doc?.querySelector) return false;
  let link = doc.querySelector('link[rel="manifest"]');
  if (!link && doc.head) {
    link = doc.createElement('link');
    link.rel = 'manifest';
    doc.head.append(link);
  }
  if (link) link.setAttribute('href', ATLAS_PHONE_MANIFEST);
  const title = doc.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (title) title.setAttribute('content', 'Atlas');
  return true;
}
