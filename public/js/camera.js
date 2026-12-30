import { html, mount, icon, modal } from './ui.js';

const PROBLEMS = {
  NotAllowedError: 'Camera access is blocked. Allow the camera for this site in your browser settings, then try again.',
  NotFoundError: 'No camera was found on this device.',
  NotReadableError: 'The camera is being used by another app. Close it, then try again.',
};

/**
 * Opens a camera dialog (the rear camera on phones) and resolves to a JPEG File, or null if cancelled.
 * The camera is switched off however the dialog closes, including by leaving the page.
 */
export async function takePhoto({ title = 'Take a photo' } = {}) {
  let stream = null; let closed = false; let leave; let previewUrl = null;
  const stop = () => { stream?.getTracks().forEach((t) => t.stop()); stream = null; };
  const photo = await modal({ title, iconName: 'camera' }, (body, close) => {
    leave = () => close(null);
    window.addEventListener('hashchange', leave);
    mount(body, html`<div class="stack">
      <div class="camera whole"><video data-video playsinline muted></video><img class="hide" data-shot alt="Your photo"></div>
      <div class="small muted" data-status role="status">Starting the camera…</div>
      <div class="row" style="justify-content:flex-end">
        <button type="button" class="btn" data-again>Try again</button>
        <button type="button" class="btn primary" data-snap>${icon('camera')} Take photo</button>
        <button type="button" class="btn primary" data-use>${icon('check')} Use photo</button></div></div>`);
    const el = (name) => body.querySelector(`[data-${name}]`);
    const video = el('video'); const shot = el('shot');
    let file = null;
    const show = (state, message = '') => {
      el('snap').classList.toggle('hide', state !== 'live');
      el('use').classList.toggle('hide', state !== 'taken');
      el('again').classList.toggle('hide', state !== 'taken' && state !== 'failed');
      el('again').textContent = state === 'taken' ? 'Retake' : 'Try again';
      video.classList.toggle('hide', state === 'taken'); shot.classList.toggle('hide', state !== 'taken');
      el('status').textContent = message;
    };
    const start = async () => {
      show('starting', 'Starting the camera…');
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser can’t use the camera here. Add a photo from your files instead.');
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1600 }, height: { ideal: 1200 } }, audio: false });
        if (closed) { s.getTracks().forEach((t) => t.stop()); return; } // cancelled while the browser was asking
        stream = s; video.srcObject = s;
        await video.play();
        show('live');
      } catch (e) {
        stop();
        if (!closed) show('failed', PROBLEMS[e.name] || e.message);
      }
    };
    el('snap').onclick = async () => {
      el('snap').disabled = true;
      const c = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
      c.getContext('2d').drawImage(video, 0, 0);
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
      el('snap').disabled = false;
      if (closed) return;
      if (!blob) { show('live', 'That photo didn’t work. Try again.'); return; }
      stop();
      file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = shot.src = URL.createObjectURL(file);
      show('taken');
    };
    el('again').onclick = start;
    el('use').onclick = () => close(file);
    start();
  });
  closed = true;
  stop();
  window.removeEventListener('hashchange', leave);
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  return photo;
}
