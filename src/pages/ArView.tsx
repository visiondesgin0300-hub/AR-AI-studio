import React, { useState, useEffect, useRef } from 'react';
import { Navigation, X, ShieldCheck, ScanLine, Radar, AlertTriangle, Sparkles } from 'lucide-react';
import { cn } from '../lib/utils';
import { motion } from 'motion/react';
import { useLanguage } from '../hooks/useLanguage';
import * as THREE from 'three';
import { ArToolkitSource, ArToolkitContext, ArMarkerControls } from '@ar-js-org/ar.js/three.js/build/ar-threex.mjs';
import { getMarkerForShelf, MARKER_PHYSICAL_SIZE_METERS } from '../lib/arMarkers';
import { Book } from '../types';
import { getShelfPlacement, ordinal, AVG_SPINE_WIDTH_METERS, SPINE_HEIGHT_METERS } from '../lib/shelfOrder';

interface ArViewProps {
  book: Book;
  onClose: () => void;
  key?: string | number;
}

export function ArView({ book, onClose }: ArViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [distance, setDistance] = useState<number | null>(null);
  const [markerFound, setMarkerFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [markerScreenPos, setMarkerScreenPos] = useState<{ x: number; y: number } | null>(null);
  const { t, dir, language } = useLanguage();
  const markerId = getMarkerForShelf(book.shelf);
  const ar = language === 'ar';
  // Where the book stands on the shelf, from call-number order (see shelfOrder.ts).
  const placement = React.useMemo(() => getShelfPlacement(book), [book]);
  const [bookScreenPos, setBookScreenPos] = useState<{ x: number; y: number } | null>(null);
  // Smart Lens after the marker: the AI looks for the spine in the live frame.
  const [spineState, setSpineState] = useState<'idle' | 'looking' | 'found' | 'notInView' | 'unavailable'>('idle');
  const [spineBox, setSpineBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const bookWorldPosRef = useRef<THREE.Vector3 | null>(null);

  // Refs written by the RAF loop, read by the 80ms polling effect — avoids
  // hammering React state at 60fps while still keeping the floating label smooth.
  const markerWorldPosRef = useRef<THREE.Vector3 | null>(null);
  const arCameraRef = useRef<THREE.Camera | null>(null);
  const glRendererRef = useRef<THREE.WebGLRenderer | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const markerValue = getMarkerForShelf(book.shelf);
    if (markerValue === undefined) {
      setError(t('markerNotConfigured'));
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError(t('cameraUnsupported'));
      return;
    }

    let disposed = false;
    let rafId = 0;
    let renderer: THREE.WebGLRenderer | null = null;
    let arToolkitContext: InstanceType<typeof ArToolkitContext> | null = null;
    let arToolkitSource: InstanceType<typeof ArToolkitSource> | null = null;
    let resize = () => {};

    // Last-resort safety net: catches errors AR.js throws inside its own async
    // callbacks (camera-ready, context-ready), which run after this effect's
    // synchronous try/catch has already exited and would otherwise go uncaught.
    const onUnexpectedError = (event: ErrorEvent | PromiseRejectionEvent) => {
      if (disposed) return;
      const reason = 'reason' in event ? event.reason : event.error;
      const message = reason instanceof Error ? reason.message : String(reason ?? 'unknown error');
      console.error('AR setup failed:', message);
      setError(t('arSetupFailed'));
    };
    window.addEventListener('error', onUnexpectedError);
    window.addEventListener('unhandledrejection', onUnexpectedError);

    async function setup() {
      // AR.js only ever requests facingMode:"environment" as a soft hint, which
      // some Android tablets ignore and default to the front camera anyway.
      // Probe for the real rear camera's deviceId first and pin to it explicitly.
      let rearCameraId: string | undefined;
      try {
        const probeStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { exact: 'environment' } },
        });
        probeStream.getTracks().forEach((track) => track.stop());
        const devices = await navigator.mediaDevices.enumerateDevices();
        rearCameraId = devices.find(
          (d) => d.kind === 'videoinput' && /back|rear|environment/i.test(d.label)
        )?.deviceId;
      } catch {
        // No distinguishable rear camera via exact match; fall back to AR.js's
        // own default (non-exact) "environment" request below.
      }
      if (disposed) return;

      let webglRenderer: THREE.WebGLRenderer;
      try {
        webglRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      } catch {
        setError(t('webglUnsupported'));
        return;
      }
      renderer = webglRenderer;

      try {
        webglRenderer.setClearColor(0x000000, 0);
        webglRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        webglRenderer.setSize(window.innerWidth, window.innerHeight);
        Object.assign(webglRenderer.domElement.style, {
          position: 'absolute',
          inset: '0',
          width: '100%',
          height: '100%',
          zIndex: '5',
        });
        container.appendChild(webglRenderer.domElement);

        const scene = new THREE.Scene();
        const camera = new THREE.Camera();
        arCameraRef.current = camera;
        glRendererRef.current = webglRenderer;
        scene.add(camera);

        // AR.js toggles markerRoot.visible off on any single frame it fails to
        // redetect the marker, which happens routinely (lighting, hand shake,
        // camera noise) even while genuinely "locked on". Track it separately
        // in a display group so the ring doesn't flicker on every dropped frame.
        const markerRoot = new THREE.Group();
        scene.add(markerRoot);

        const displayGroup = new THREE.Group();
        displayGroup.visible = false;
        scene.add(displayGroup);

        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(0.5, 0.04, 16, 48),
          new THREE.MeshBasicMaterial({ color: 0xd9b310, transparent: true, opacity: 0.85 })
        );
        ring.rotation.x = Math.PI / 2;
        displayGroup.add(ring);

        const cone = new THREE.Mesh(
          new THREE.ConeGeometry(0.15, 0.4, 24),
          new THREE.MeshBasicMaterial({ color: 0xd9b310 })
        );
        cone.position.y = 0.4;
        displayGroup.add(cone);

        // Estimated spot of the book on the shelf: a highlight the size of a
        // spine, to the right of the marker, with an arrow bobbing above it.
        let bookArrow: THREE.Mesh | null = null;
        let bookArrowBaseZ = 0;
        if (placement) {
          const bookGroup = new THREE.Group();
          bookGroup.position.set(placement.x, 0.005, placement.z);
          const spine = new THREE.PlaneGeometry(AVG_SPINE_WIDTH_METERS, SPINE_HEIGHT_METERS);
          const fill = new THREE.Mesh(spine, new THREE.MeshBasicMaterial({ color: 0xd9b310, transparent: true, opacity: 0.25, side: THREE.DoubleSide, depthWrite: false }));
          fill.rotation.x = -Math.PI / 2;
          bookGroup.add(fill);
          const outline = new THREE.LineSegments(new THREE.EdgesGeometry(spine), new THREE.LineBasicMaterial({ color: 0xd9b310 }));
          outline.rotation.x = -Math.PI / 2;
          bookGroup.add(outline);
          bookArrow = new THREE.Mesh(new THREE.ConeGeometry(0.018, 0.045, 20), new THREE.MeshBasicMaterial({ color: 0xd9b310 }));
          bookArrow.rotation.x = Math.PI / 2; // tip points down the shelf, at the spine
          bookArrowBaseZ = -SPINE_HEIGHT_METERS / 2 - 0.04;
          bookArrow.position.z = bookArrowBaseZ;
          bookGroup.add(bookArrow);
          displayGroup.add(bookGroup);
        }
        const bookLocal = placement ? new THREE.Vector3(placement.x, 0, placement.z) : null;

        const source = new ArToolkitSource({
          sourceType: 'webcam',
          sourceWidth: 640,
          sourceHeight: 480,
          deviceId: rearCameraId ?? null,
        });
        arToolkitSource = source;

        const context = new ArToolkitContext({
          cameraParametersUrl: '/ar/camera_para.dat',
          detectionMode: 'mono_and_matrix',
          matrixCodeType: '3x3',
          canvasWidth: 640,
          canvasHeight: 480,
        });
        arToolkitContext = context;

        resize = () => {
          source.onResizeElement();
          source.copyElementSizeTo(webglRenderer.domElement);
          if (context.arController !== null) {
            source.copyElementSizeTo(context.arController.canvas);
          }
        };

        source.init(
          () => {
            if (disposed) return;
            try {
              window.setTimeout(resize, 300);
              const videoEl = document.getElementById('arjs-video');
              if (videoEl && container) {
                Object.assign(videoEl.style, {
                  position: 'absolute',
                  inset: '0',
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  zIndex: '0',
                  marginLeft: '0',
                  marginTop: '0',
                });
                container.insertBefore(videoEl, container.firstChild);
              }
            } catch (err) {
              console.error('AR setup failed:', err);
              setError(t('arSetupFailed'));
            }
          },
          (err: { name: string; message: string }) => {
            console.error('Camera access failed:', err);
            if (!disposed) setError(t('cameraAccessError'));
          }
        );

        window.addEventListener('resize', resize);

        context.init(() => {
          if (disposed) return;
          try {
            camera.projectionMatrix.copy(context.getProjectionMatrix());
          } catch (err) {
            console.error('AR setup failed:', err);
            setError(t('arSetupFailed'));
          }
        });

        new ArMarkerControls(context, markerRoot, {
          type: 'barcode',
          barcodeValue: markerValue,
          changeMatrixMode: 'modelViewMatrix',
          size: MARKER_PHYSICAL_SIZE_METERS,
        });

        // How many consecutive dropped frames to tolerate before actually
        // treating the marker as lost (roughly half a second at 60fps).
        const LOST_GRACE_FRAMES = 30;
        let lostFrames = LOST_GRACE_FRAMES + 1;

        const animate = () => {
          if (disposed) return;
          try {
            if (source.ready) {
              context.update(source.domElement);
            }
            if (markerRoot.visible) {
              lostFrames = 0;
              displayGroup.position.copy(markerRoot.position);
              displayGroup.quaternion.copy(markerRoot.quaternion);
              displayGroup.visible = true;
              setDistance(markerRoot.position.length());
              setMarkerFound(true);
              markerWorldPosRef.current = markerRoot.position.clone();
              if (bookLocal) {
                displayGroup.updateMatrixWorld();
                bookWorldPosRef.current = displayGroup.localToWorld(bookLocal.clone());
              }
            } else if (lostFrames <= LOST_GRACE_FRAMES) {
              lostFrames += 1;
            } else {
              displayGroup.visible = false;
              setMarkerFound(false);
              markerWorldPosRef.current = null;
              bookWorldPosRef.current = null;
            }
            if (bookArrow) bookArrow.position.z = bookArrowBaseZ + 0.012 * Math.sin(performance.now() / 260);
            webglRenderer.render(scene, camera);
            rafId = requestAnimationFrame(animate);
          } catch (err) {
            console.error('AR setup failed:', err);
            setError(t('arSetupFailed'));
          }
        };
        animate();
      } catch (err) {
        console.error('AR setup failed:', err);
        setError(t('arSetupFailed'));
      }
    }
    setup();

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('error', onUnexpectedError);
      window.removeEventListener('unhandledrejection', onUnexpectedError);
      arToolkitContext?.dispose();
      arToolkitSource?.dispose();
      renderer?.dispose();
      if (renderer?.domElement.parentElement) {
        renderer.domElement.parentElement.removeChild(renderer.domElement);
      }
      arCameraRef.current = null;
      glRendererRef.current = null;
      markerWorldPosRef.current = null;
    };
  }, [book.shelf, t, placement]);

  // Poll the RAF-written refs at ~12fps to project the 3D marker position onto
  // 2D screen coordinates for the floating HTML info label.
  useEffect(() => {
    const timer = setInterval(() => {
      const pos = markerWorldPosRef.current;
      const cam = arCameraRef.current;
      const rend = glRendererRef.current;
      if (!pos || !cam || !rend) {
        setMarkerScreenPos(null);
        setBookScreenPos(null);
        return;
      }
      const w = rend.domElement.clientWidth || window.innerWidth;
      const h = rend.domElement.clientHeight || window.innerHeight;
      const v = pos.clone();
      v.project(cam);
      setMarkerScreenPos({
        x: Math.round((v.x * 0.5 + 0.5) * w),
        y: Math.round((-v.y * 0.5 + 0.5) * h),
      });
      const bp = bookWorldPosRef.current;
      if (bp) {
        const b = bp.clone().project(cam);
        setBookScreenPos({ x: Math.round((b.x * 0.5 + 0.5) * w), y: Math.round((-b.y * 0.5 + 0.5) * h) });
      } else {
        setBookScreenPos(null);
      }
    }, 80);
    return () => clearInterval(timer);
  }, []);

  // Once the shelf marker is locked, ask the vision AI every few seconds where
  // the book's spine is in the live frame, and outline it on screen.
  useEffect(() => {
    if (!markerFound || spineState === 'unavailable') return;
    let cancelled = false;
    let busy = false;
    const canvas = document.createElement('canvas');
    const look = async () => {
      if (busy || cancelled) return;
      const video = document.getElementById('arjs-video') as HTMLVideoElement | null;
      if (!video || video.readyState < 2 || !video.videoWidth) return;
      busy = true;
      setSpineState((s) => (s === 'found' ? s : 'looking'));
      try {
        const vw = video.videoWidth, vh = video.videoHeight;
        canvas.width = vw; canvas.height = vh;
        canvas.getContext('2d')?.drawImage(video, 0, 0, vw, vh);
        const imageData = canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
        const res = await fetch('/api/spine-find', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageData,
            bookId: book.id,
            expectedPosition: placement ? `${ordinal(placement.index + 1, false)} of ${placement.count}` : undefined,
          }),
        });
        const data = res.ok ? await res.json() : { found: false, error: true };
        if (cancelled) return;
        if (data.unavailable) { setSpineState('unavailable'); setSpineBox(null); return; }
        if (data.found && Array.isArray(data.box)) {
          // The video is shown with object-fit: cover, so map the frame's
          // normalised box onto the cropped, scaled picture on screen.
          const W = video.clientWidth || window.innerWidth, H = video.clientHeight || window.innerHeight;
          const sc = Math.max(W / vw, H / vh);
          const ox = (W - vw * sc) / 2, oy = (H - vh * sc) / 2;
          const [ymin, xmin, ymax, xmax] = data.box as number[];
          setSpineBox({ x0: ox + (xmin / 1000) * vw * sc, y0: oy + (ymin / 1000) * vh * sc, x1: ox + (xmax / 1000) * vw * sc, y1: oy + (ymax / 1000) * vh * sc });
          setSpineState('found');
        } else {
          setSpineBox(null);
          setSpineState('notInView');
        }
      } catch {
        if (!cancelled) setSpineState('notInView');
      } finally {
        busy = false;
      }
    };
    const first = window.setTimeout(look, 1200);
    const timer = window.setInterval(look, 4000);
    return () => { cancelled = true; window.clearTimeout(first); window.clearInterval(timer); };
  }, [markerFound, book.id, placement, spineState === 'unavailable']);

  useEffect(() => {
    if (!markerFound) { setSpineBox(null); setSpineState((s) => (s === 'unavailable' ? s : 'idle')); }
  }, [markerFound]);

  const neighbourName = (b?: Book) => (b ? (ar ? b.title : (b.titleEn ?? b.title)) : null);

  return (
    <motion.div
      ref={containerRef}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="relative w-full h-full bg-black overflow-hidden font-sans"
    >
      {/* Futuristic HUD Scanning Grid */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden z-[6]">
        <div className="absolute inset-0 opacity-10" style={{ backgroundImage: 'linear-gradient(rgba(217,179,16,0.1) 1px, transparent 1px), linear-gradient(90deg, rgba(217,179,16,0.1) 1px, transparent 1px)', backgroundSize: '100px 100px' }}></div>

        {/* Scanning Line - only while the real marker hasn't been detected yet */}
        {!markerFound && !error && (
          <motion.div
            animate={{ top: ['0%', '100%'] }}
            transition={{ duration: 4, repeat: Infinity, ease: "linear" }}
            className="absolute left-0 w-full h-1 bg-gradient-to-r from-transparent via-accent/50 to-transparent shadow-[0_0_15px_rgba(217,179,16,0.5)] z-20"
          />
        )}
      </div>

      {/* ── Floating AR Info Label — projected from 3D marker world position ── */}
      {markerFound && markerScreenPos && (
        <motion.div
          className="absolute pointer-events-none z-[15]"
          style={{
            left: Math.max(80, Math.min(markerScreenPos.x, window.innerWidth - 80)),
            top: Math.max(100, Math.min(markerScreenPos.y - 30, window.innerHeight - 180)),
            transform: 'translate(-50%, -100%)',
          }}
          initial={{ opacity: 0, scale: 0.85, y: 10 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.85 }}
          transition={{ duration: 0.2 }}
        >
          {/* Info card */}
          <div
            className="bg-black/80 border border-accent/60 backdrop-blur-xl rounded-2xl px-4 py-3 shadow-2xl min-w-[170px] max-w-[220px]"
            style={{ boxShadow: '0 0 24px rgba(217,179,16,0.3), 0 8px 32px rgba(0,0,0,0.6)' }}
          >
            <div className="text-[8px] font-black text-accent/80 uppercase tracking-[0.2em] mb-1">
              {language === 'ar' ? 'الرف المستهدف' : 'TARGET SHELF'}
            </div>
            <div className="text-white font-black text-2xl leading-none mb-1.5">{book.shelf}</div>
            <div className="text-white/75 text-[10px] font-bold leading-snug line-clamp-2 mb-2">
              {language === 'ar' ? book.title : (book.titleEn ?? book.title)}
            </div>
            {distance !== null && (
              <div className="flex items-center gap-1.5">
                <div className={cn(
                  'w-1.5 h-1.5 rounded-full',
                  distance < 0.35 ? 'bg-emerald-400 animate-ping' : 'bg-accent animate-pulse'
                )} />
                <span className={cn('text-[9px] font-black uppercase', distance < 0.35 ? 'text-emerald-400' : 'text-accent')}>
                  {distance < 0.35
                    ? (language === 'ar' ? '✓ وصلت!' : '✓ You found it!')
                    : `${distance.toFixed(1)}m`}
                </span>
              </div>
            )}
          </div>
          {/* Connector line from card to marker position */}
          <div className="w-px h-7 bg-gradient-to-b from-accent/60 to-transparent mx-auto" />
          {/* Crosshair dot at marker */}
          <div className="w-3 h-3 rounded-full border-2 border-accent bg-accent/30 mx-auto shadow-[0_0_8px_rgba(217,179,16,0.8)]" />
        </motion.div>
      )}


      {/* ── Where the book is on this shelf: estimate from call-number order,
          confirmed by the AI spine finder when it can read the spine ── */}
      {markerFound && placement && bookScreenPos && spineState !== 'found' && (
        <div
          className="absolute pointer-events-none z-[15]"
          style={{
            left: Math.max(90, Math.min(bookScreenPos.x, window.innerWidth - 90)),
            top: Math.max(110, Math.min(bookScreenPos.y - 90, window.innerHeight - 220)),
            transform: 'translate(-50%, -100%)',
          }}
        >
          <div className={cn('bg-black/80 border border-accent/60 backdrop-blur-xl rounded-2xl px-3 py-2 shadow-2xl max-w-[230px]', dir === 'rtl' ? 'text-right' : 'text-left')}>
            <div className="text-[9px] font-black text-accent uppercase tracking-[0.2em]">{ar ? 'كتابك هنا تقريبًا' : 'Your book is about here'}</div>
            <div className="text-white text-[11px] font-black leading-snug mt-0.5">
              {ar
                ? `${ordinal(placement.index + 1, true)} من اليسار (من ${placement.count})`
                : `${ordinal(placement.index + 1, false)} from the left (of ${placement.count})`}
            </div>
            {(placement.left || placement.right) && (
              <div className="text-white/55 text-[10px] font-bold leading-snug line-clamp-2">
                {placement.left && placement.right
                  ? (ar ? `بين «${neighbourName(placement.left)}» و«${neighbourName(placement.right)}»` : `Between “${neighbourName(placement.left)}” and “${neighbourName(placement.right)}”`)
                  : placement.left
                  ? (ar ? `بعد «${neighbourName(placement.left)}»` : `After “${neighbourName(placement.left)}”`)
                  : (ar ? `قبل «${neighbourName(placement.right)}»` : `Before “${neighbourName(placement.right)}”`)}
              </div>
            )}
          </div>
        </div>
      )}

      {spineState === 'found' && spineBox && (
        <div
          className="absolute pointer-events-none z-[16] rounded-lg border-[3px] border-emerald-400 shadow-[0_0_24px_rgba(52,211,153,0.6)]"
          style={{ left: spineBox.x0 - 6, top: spineBox.y0 - 6, width: spineBox.x1 - spineBox.x0 + 12, height: spineBox.y1 - spineBox.y0 + 12 }}
        >
          <div className="absolute -top-9 left-1/2 -translate-x-1/2 bg-emerald-500 text-white rounded-xl px-3 py-1.5 text-[10px] font-black uppercase tracking-widest shadow-xl whitespace-nowrap flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5" />
            {ar ? 'هذا كتابك' : 'This is your book'}
          </div>
        </div>
      )}

      {markerFound && placement && (
        <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-20 pointer-events-none">
          <div className={cn('bg-black/70 border border-white/15 backdrop-blur-xl rounded-full px-4 py-2 shadow-xl flex items-center gap-2 text-[10px] font-black uppercase tracking-widest whitespace-nowrap',
            spineState === 'found' ? 'text-emerald-400' : spineState === 'looking' ? 'text-accent' : 'text-white/70')}>
            <Sparkles className={cn('w-3.5 h-3.5', spineState === 'looking' && 'animate-pulse')} />
            {spineState === 'found'
              ? (ar ? 'العدسة الذكية وجدت الكعب' : 'Smart Lens found the spine')
              : spineState === 'looking'
              ? (ar ? 'العدسة الذكية تبحث عن الكعب…' : 'Smart Lens is looking for the spine…')
              : spineState === 'notInView'
              ? (ar ? 'وجّه الكاميرا نحو السهم الأصفر' : 'Point the camera at the yellow arrow')
              : spineState === 'unavailable'
              ? (ar ? 'الموقع تقديري حسب رقم الاستدعاء' : 'Position estimated from the call number')
              : (ar ? 'جارٍ التجهيز…' : 'Getting ready…')}
          </div>
        </div>
      )}

      {/* Searching prompt - shown until the physical shelf marker is actually recognized */}
      {!markerFound && !error && (
        <div className="absolute inset-0 z-[6] flex flex-col items-center justify-center pointer-events-none gap-6 text-center px-10">
          <motion.div animate={{ scale: [1, 1.15, 1] }} transition={{ duration: 1.5, repeat: Infinity }}>
            <ScanLine className="w-16 h-16 text-accent" />
          </motion.div>
          <p className="text-white font-black text-sm uppercase tracking-widest">{t('scanningForMarker')}</p>
          <p className="text-white/60 font-bold text-xs">{t('pointCameraAtShelfLabel', { shelf: book.shelf ?? '' })}</p>
        </div>
      )}

      {/* Camera / marker access error */}
      {error && (
        <div className="absolute inset-0 z-[6] flex items-center justify-center px-10">
          <div className="pointer-events-auto max-w-xs w-full flex flex-col items-center gap-4 text-center glass-panel bg-white/5 border-white/15 backdrop-blur-xl px-8 py-8 rounded-[2rem]">
            <div className="w-14 h-14 rounded-2xl bg-red-500/15 border border-red-500/30 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-7 h-7 text-red-400" />
            </div>
            <p className="text-white font-black text-sm leading-relaxed">{error}</p>
            <button
              onClick={onClose}
              className="px-6 py-3 bg-white text-primary rounded-2xl text-[11px] font-black uppercase tracking-widest hover:brightness-95 transition-all active:scale-95"
            >
              {t('close')}
            </button>
          </div>
        </div>
      )}

      {/* AR HUD Elements - Top Bar */}
      <div className={cn("absolute top-10 left-8 right-8 z-20 flex justify-between items-start pointer-events-none", dir === 'rtl' ? 'flex-row-reverse' : 'flex-row')}>
         <div className={cn("flex gap-4", dir === 'rtl' ? 'flex-row-reverse' : 'flex-row')}>
            <div className={cn("glass-panel p-5 bg-white/5 border-white/20 backdrop-blur-xl flex items-center gap-5 shadow-[0_0_30px_rgba(0,0,0,0.5)]", dir === 'rtl' ? 'flex-row-reverse text-right' : 'flex-row text-left')}>
               <div className="w-12 h-12 bg-accent rounded-2xl flex items-center justify-center text-primary shadow-[0_0_20px_rgba(217,179,16,0.3)]">
                  <Navigation className={cn("w-6 h-6 animate-pulse", dir === 'rtl' ? 'rotate-180' : '')} />
               </div>
               <div>
                  <div className="text-[10px] font-black text-accent uppercase tracking-[0.2em] mb-1">{t('effectiveGuidance')}</div>
                  <div className="text-lg font-black text-white">{t('headTowardsShelf', { shelf: book.shelf })}</div>
               </div>
            </div>

            <div className={cn("glass-panel px-6 py-4 bg-white/5 border-white/20 backdrop-blur-xl flex flex-col justify-center gap-1 shadow-[0_0_30px_rgba(0,0,0,0.5)]", dir === 'rtl' ? 'text-right' : 'text-left')}>
               <div className="text-[9px] font-black text-white/40 uppercase tracking-widest">{t('accuracy')}</div>
               <div className={cn("text-sm font-black flex items-center gap-2", markerFound ? "text-emerald-400" : "text-white/40")}>
                 <ShieldCheck className="w-4 h-4" />
                 {markerFound ? t('markerLocked') : t('scanningForMarker')}
               </div>
            </div>
         </div>

         <button
           onClick={onClose}
           className="p-5 bg-primary/20 hover:bg-primary border-white/20 backdrop-blur-xl rounded-[1.5rem] text-white pointer-events-auto transition-all shadow-2xl active:scale-90"
         >
            <X className="w-7 h-7" />
         </button>
      </div>

      {/* Technical telemetry readout - real tracking data styled as an AR
          engine HUD, reinforcing that this is a live computer-vision system
          rather than a static map screenshot. */}
      {!error && (
        <div className={cn("absolute top-40 z-20 hidden sm:flex flex-col gap-3 pointer-events-none font-mono", dir === 'rtl' ? 'right-8 items-end text-right' : 'left-8 items-start text-left')}>
          <div className="flex items-center gap-2 text-accent/80">
            <Radar className="w-3.5 h-3.5 animate-spin [animation-duration:3s]" />
            <span className="text-[9px] font-black uppercase tracking-[0.2em]">{t('hudEngineLabel')}</span>
          </div>
          <span className="text-[10px] font-bold text-white/70 uppercase tracking-widest">{t('hudEngineStatus')}</span>

          <div className="w-8 h-px bg-white/20 my-1" />

          <span className="text-[9px] font-black text-white/40 uppercase tracking-[0.2em]">{t('hudTargetMarkerLabel')}</span>
          <span className="text-[10px] font-bold text-white/70 uppercase tracking-widest">#{markerId ?? '--'} · {book.shelf}</span>

          <div className="w-8 h-px bg-white/20 my-1" />

          <span className="text-[9px] font-black text-white/40 uppercase tracking-[0.2em]">{t('hudTrackingLabel')}</span>
          <span className={cn("text-[10px] font-bold uppercase tracking-widest", markerFound ? "text-emerald-400" : "text-white/70")}>
            {markerFound ? t('hudTrackingLocked') : t('hudTrackingSearching')}
          </span>
        </div>
      )}

      {!error && (
        <div className={cn("absolute top-40 z-20 hidden sm:flex flex-col gap-3 pointer-events-none font-mono", dir === 'rtl' ? 'left-8 items-start text-left' : 'right-8 items-end text-right')}>
          <span className="text-[9px] font-black text-white/40 uppercase tracking-[0.2em]">{t('hudDistanceVectorLabel')}</span>
          <span className="text-[10px] font-bold text-white/70 uppercase tracking-widest">{distance !== null ? `${distance.toFixed(2)}m` : '--'}</span>

          <div className="w-8 h-px bg-white/20 my-1" />

          <span className="text-[9px] font-black text-white/40 uppercase tracking-[0.2em]">{t('hudMarkerSizeLabel')}</span>
          <span className="text-[10px] font-bold text-white/70 uppercase tracking-widest">{Math.round(MARKER_PHYSICAL_SIZE_METERS * 100)}cm</span>

          {!markerFound && (
            <>
              <div className="w-8 h-px bg-white/20 my-1" />
              <span className="text-[9px] font-bold text-white/50 normal-case tracking-normal max-w-[160px] leading-relaxed">{t('hudAlignCameraHint')}</span>
            </>
          )}
        </div>
      )}

    </motion.div>
  );
}
