import { useRef, useState, useSyncExternalStore } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Film, Plus, Trash2, Volume2, VolumeX } from 'lucide-react';
import type { DocInfo } from './worker/types.ts';
import { addAudioFile, audioTrack, clipLength, setAudioTrack, subscribeAudio, type AudioClip } from './app/audioTrack.ts';
import { currentTime, openRenderVideo } from './RenderVideoDialog.tsx';

const ICON = { size: 16, strokeWidth: 1.75 };

// Window > Timeline: the document's audio track (add clips, mute, volume, per-clip timing and fades) and
// Render Video.
export function AudioTrackRow({ doc }: { doc: DocInfo }) {
  const track = useSyncExternalStore(subscribeAudio, () => audioTrack(doc.key));
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (f: Parameters<typeof setAudioTrack>[1]) => setAudioTrack(doc.key, f);
  const setClip = (id: number, p: Partial<AudioClip>) => set(tr => ({ ...tr, clips: tr.clips.map(c => (c.id === id ? { ...c, ...p } : c)) }));

  async function add(files: FileList | null) {
    setError(null);
    for (const f of files ?? []) {
      try { await addAudioFile(doc.key, f, currentTime(doc)); } catch {
        const file = f.name;
        setError(t`The browser cannot decode the audio file “${file}”.`);
      }
    }
  }

  const num = (c: AudioClip, k: 'start' | 'in' | 'out' | 'fadeIn' | 'fadeOut', label: string, max?: number) => (
    <label>{label} <input type="number" min={0} max={max} step={0.01} value={Number(c[k].toFixed(3))}
      onChange={e => { const v = Number(e.currentTarget.value); if (v >= 0) setClip(c.id, { [k]: v }); }} /></label>
  );

  return (
    <div className="timeline-audio">
      <div className="layers-footer">
        <span><Trans>Audio Track</Trans></span>
        <button aria-label={t`Add Audio`} title={t`Add Audio`} onClick={() => input.current?.click()}><Plus {...ICON} /></button>
        <button aria-label={track.mute ? t`Unmute Audio Track` : t`Mute Audio Track`} title={track.mute ? t`Unmute Audio Track` : t`Mute Audio Track`}
          aria-pressed={track.mute} onClick={() => set(tr => ({ ...tr, mute: !tr.mute }))}>
          {track.mute ? <VolumeX {...ICON} /> : <Volume2 {...ICON} />}
        </button>
        <input type="range" aria-label={t`Audio Track Volume`} min={0} max={1} step={0.01} value={track.volume}
          onChange={e => { const v = Number(e.currentTarget.value); set(tr => ({ ...tr, volume: v })); }} />
        <button aria-label={t`Render Video…`} title={t`Render Video…`} onClick={() => openRenderVideo(doc)}><Film {...ICON} /></button>
        <input ref={input} type="file" accept="audio/*" multiple hidden onChange={e => { void add(e.currentTarget.files); e.currentTarget.value = ''; }} />
      </div>
      {error && <p className="hint bad" role="alert">{error}</p>}
      {track.clips.map(c => (
        <details key={c.id} className="timeline-audio-clip">
          <summary>
            {c.name} ({clipLength(c).toFixed(2)} s)
            <button aria-label={c.mute ? t`Unmute Clip` : t`Mute Clip`} title={c.mute ? t`Unmute Clip` : t`Mute Clip`} aria-pressed={c.mute}
              onClick={e => { e.preventDefault(); setClip(c.id, { mute: !c.mute }); }}>
              {c.mute ? <VolumeX {...ICON} /> : <Volume2 {...ICON} />}
            </button>
            <button aria-label={t`Delete Clip`} title={t`Delete Clip`}
              onClick={e => { e.preventDefault(); set(tr => ({ ...tr, clips: tr.clips.filter(x => x.id !== c.id) })); }}><Trash2 {...ICON} /></button>
          </summary>
          {num(c, 'start', t`Start (s):`)}
          {num(c, 'in', t`In (s):`, c.buffer.duration)}
          {num(c, 'out', t`Out (s):`, c.buffer.duration)}
          {num(c, 'fadeIn', t`Fade In (s):`)}
          {num(c, 'fadeOut', t`Fade Out (s):`)}
          <label><Trans>Volume:</Trans> <input type="range" min={0} max={1} step={0.01} value={c.volume}
            onChange={e => setClip(c.id, { volume: Number(e.currentTarget.value) })} /></label>
        </details>
      ))}
    </div>
  );
}
