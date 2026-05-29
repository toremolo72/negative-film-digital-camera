"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * ネガフィルムをカメラで撮影し、リアルタイムでポジ画像に変換するコンポーネント。
 *
 * 変換の中核は「チャンネルごとの自動レベル補正 + 反転」。
 * カラーネガはオレンジのベースマスクを持つため、単純な色反転だけでは
 * 青みがかった不自然な色になる。RGB各チャンネルを独立して
 * パーセンタイルでクリップ・正規化することで、このオレンジかぶりを
 * 中和しつつ階調を最大化する。
 */

type Mode = "color" | "bw";

// ライブプレビューの処理解像度（長辺）。低めにして滑らかさを優先する。
const PREVIEW_MAX = 540;
// 自動レベルで切り捨てる上下のパーセンタイル（ハイライト飛び・ホコリ対策）。
const CLIP_FRACTION = 0.005;

/**
 * ImageData にネガ→ポジ変換を適用する（破壊的）。
 * exposure: -1.0〜1.0 / contrast: -1.0〜1.0
 */
function convertNegative(
  data: Uint8ClampedArray,
  mode: Mode,
  exposure: number,
  contrast: number,
) {
  const n = data.length;
  const pixelCount = n / 4;

  // --- チャンネルごとのヒストグラム（256ビン）---
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  for (let i = 0; i < n; i += 4) {
    histR[data[i]]++;
    histG[data[i + 1]]++;
    histB[data[i + 2]]++;
  }

  // パーセンタイルから下限・上限を求める
  const clipCount = Math.max(1, Math.floor(pixelCount * CLIP_FRACTION));
  const bounds = (hist: Uint32Array): [number, number] => {
    let lo = 0;
    let hi = 255;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc > clipCount) {
        lo = v;
        break;
      }
    }
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += hist[v];
      if (acc > clipCount) {
        hi = v;
        break;
      }
    }
    if (hi <= lo) hi = lo + 1;
    return [lo, hi];
  };

  let loR: number, hiR: number, loG: number, hiG: number, loB: number, hiB: number;
  if (mode === "color") {
    [loR, hiR] = bounds(histR);
    [loG, hiG] = bounds(histG);
    [loB, hiB] = bounds(histB);
  } else {
    // B&W: 全チャンネル共通の範囲（色かぶりを補正せず純粋に反転）
    const combined = new Uint32Array(256);
    for (let v = 0; v < 256; v++) combined[v] = histR[v] + histG[v] + histB[v];
    const [lo, hi] = bounds(combined);
    loR = loG = loB = lo;
    hiR = hiG = hiB = hi;
  }

  // ルックアップテーブルを作成: 入力値 -> 反転＆正規化＆露出＆コントラスト
  const expGain = Math.pow(2, exposure * 1.5); // 露出（ストップ換算に近い感覚）
  const cf = (259 * (contrast * 255 + 255)) / (255 * (259 - contrast * 255)); // コントラスト係数

  const buildLut = (lo: number, hi: number): Uint8ClampedArray => {
    const lut = new Uint8ClampedArray(256);
    const range = hi - lo;
    for (let v = 0; v < 256; v++) {
      // 反転してから [lo,hi] を [0,255] に正規化
      let out = ((hi - v) / range) * 255;
      out *= expGain;
      out = cf * (out - 128) + 128;
      lut[v] = out;
    }
    return lut;
  };

  const lutR = buildLut(loR, hiR);
  const lutG = buildLut(loG, hiG);
  const lutB = buildLut(loB, hiB);

  if (mode === "bw") {
    for (let i = 0; i < n; i += 4) {
      const r = lutR[data[i]];
      const g = lutG[data[i + 1]];
      const b = lutB[data[i + 2]];
      // 知覚輝度でグレースケール化
      const y = (r * 0.299 + g * 0.587 + b * 0.114) | 0;
      data[i] = y;
      data[i + 1] = y;
      data[i + 2] = y;
    }
  } else {
    for (let i = 0; i < n; i += 4) {
      data[i] = lutR[data[i]];
      data[i + 1] = lutG[data[i + 1]];
      data[i + 2] = lutB[data[i + 2]];
    }
  }
}

export default function NegativeCamera() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);
  const streamRef = useRef<MediaStream | null>(null);

  const [status, setStatus] = useState<"idle" | "starting" | "live" | "error">(
    "idle",
  );
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [facing, setFacing] = useState<"environment" | "user">("environment");
  const [mode, setMode] = useState<Mode>("color");
  const [exposure, setExposure] = useState(0);
  const [contrast, setContrast] = useState(0);
  const [showRaw, setShowRaw] = useState(false); // 変換せず元のネガを表示
  const [shot, setShot] = useState<string | null>(null); // 撮影結果 dataURL

  // 最新の設定を rAF ループから参照するための ref
  const settings = useRef({ mode, exposure, contrast, showRaw });
  useEffect(() => {
    settings.current = { mode, exposure, contrast, showRaw };
  }, [mode, exposure, contrast, showRaw]);

  const stopStream = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const startCamera = useCallback(
    async (facingMode: "environment" | "user") => {
      setStatus("starting");
      setErrorMsg("");
      stopStream();
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        setStatus("live");
      } catch (err) {
        setStatus("error");
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "カメラにアクセスできませんでした。",
        );
      }
    },
    [stopStream],
  );

  // プレビューの描画ループ
  useEffect(() => {
    if (status !== "live") return;
    const video = videoRef.current;
    const canvas = previewCanvasRef.current;
    if (!video || !canvas) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    const loop = () => {
      rafRef.current = requestAnimationFrame(loop);
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;

      const scale = Math.min(1, PREVIEW_MAX / Math.max(vw, vh));
      const w = Math.round(vw * scale);
      const h = Math.round(vh * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const s = settings.current;
      if (!s.showRaw) {
        const img = ctx.getImageData(0, 0, w, h);
        convertNegative(img.data, s.mode, s.exposure, s.contrast);
        ctx.putImageData(img, 0, 0);
      }
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [status]);

  // アンマウント時にカメラ停止
  useEffect(() => stopStream, [stopStream]);

  const capture = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    // フル解像度で変換
    const off = document.createElement("canvas");
    off.width = vw;
    off.height = vh;
    const octx = off.getContext("2d", { willReadFrequently: true });
    if (!octx) return;
    octx.drawImage(video, 0, 0, vw, vh);
    const s = settings.current;
    if (!s.showRaw) {
      const img = octx.getImageData(0, 0, vw, vh);
      convertNegative(img.data, s.mode, s.exposure, s.contrast);
      octx.putImageData(img, 0, 0);
    }
    setShot(off.toDataURL("image/jpeg", 0.92));
  }, []);

  const download = useCallback(() => {
    if (!shot) return;
    const a = document.createElement("a");
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    a.href = shot;
    a.download = `negative-${stamp}.jpg`;
    a.click();
  }, [shot]);

  const toggleFacing = useCallback(() => {
    const next = facing === "environment" ? "user" : "environment";
    setFacing(next);
    if (status === "live" || status === "starting") startCamera(next);
  }, [facing, status, startCamera]);

  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-black text-white">
      {/* 非表示の元映像 */}
      <video ref={videoRef} playsInline muted className="hidden" />

      {/* ヘッダー */}
      <header className="flex items-center justify-between border-b border-white/40 px-4 py-3">
        <h1 className="font-mono text-sm tracking-[0.3em] uppercase">
          Negative
        </h1>
        <span className="font-mono text-[10px] tracking-widest text-white/50">
          {mode === "color" ? "COLOR / C-41" : "B&W"}
        </span>
      </header>

      {/* ビューファインダー */}
      <div className="relative flex flex-1 items-center justify-center overflow-hidden">
        {status === "live" || shot ? null : (
          <StartScreen
            status={status}
            errorMsg={errorMsg}
            onStart={() => startCamera(facing)}
          />
        )}

        {shot ? (
          // 撮影レビュー（変換済みの data URL なので next/image ではなく素の img を使う）
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={shot}
            alt="撮影したポジ画像"
            className="max-h-full max-w-full object-contain"
          />
        ) : (
          <canvas
            ref={previewCanvasRef}
            className="max-h-full max-w-full object-contain"
            style={{ display: status === "live" ? "block" : "none" }}
          />
        )}

        {/* フレームの四隅（細い白ライン装飾） */}
        {status === "live" && !shot && <CornerFrame />}
      </div>

      {/* コントロール */}
      {shot ? (
        <ReviewControls
          onRetake={() => setShot(null)}
          onSave={download}
        />
      ) : (
        <LiveControls
          status={status}
          mode={mode}
          setMode={setMode}
          exposure={exposure}
          setExposure={setExposure}
          contrast={contrast}
          setContrast={setContrast}
          showRaw={showRaw}
          setShowRaw={setShowRaw}
          onCapture={capture}
          onToggleFacing={toggleFacing}
        />
      )}
    </div>
  );
}

function CornerFrame() {
  const base =
    "pointer-events-none absolute h-6 w-6 border-white/70";
  return (
    <>
      <span className={`${base} left-4 top-4 border-l border-t`} />
      <span className={`${base} right-4 top-4 border-r border-t`} />
      <span className={`${base} bottom-4 left-4 border-b border-l`} />
      <span className={`${base} bottom-4 right-4 border-b border-r`} />
    </>
  );
}

function StartScreen({
  status,
  errorMsg,
  onStart,
}: {
  status: string;
  errorMsg: string;
  onStart: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-6 px-8 text-center">
      <div className="font-mono text-xs leading-relaxed tracking-widest text-white/60">
        フィルムのネガをカメラにかざして
        <br />
        ポジ画像に変換します
      </div>
      <button
        onClick={onStart}
        disabled={status === "starting"}
        className="rounded-full border border-white px-8 py-3 font-mono text-sm tracking-widest transition-colors hover:bg-white hover:text-black disabled:opacity-40"
      >
        {status === "starting" ? "起動中…" : "カメラを起動"}
      </button>
      {status === "error" && (
        <p className="max-w-xs font-mono text-[11px] leading-relaxed text-white/50">
          {errorMsg}
        </p>
      )}
    </div>
  );
}

function LiveControls({
  status,
  mode,
  setMode,
  exposure,
  setExposure,
  contrast,
  setContrast,
  showRaw,
  setShowRaw,
  onCapture,
  onToggleFacing,
}: {
  status: string;
  mode: Mode;
  setMode: (m: Mode) => void;
  exposure: number;
  setExposure: (n: number) => void;
  contrast: number;
  setContrast: (n: number) => void;
  showRaw: boolean;
  setShowRaw: (b: boolean) => void;
  onCapture: () => void;
  onToggleFacing: () => void;
}) {
  const live = status === "live";
  return (
    <div className="border-t border-white/40">
      {/* スライダー類 */}
      {live && (
        <div className="flex flex-col gap-3 px-6 pt-4">
          <Slider
            label="EXPOSURE"
            value={exposure}
            onChange={setExposure}
            display={exposure > 0 ? `+${exposure.toFixed(1)}` : exposure.toFixed(1)}
          />
          <Slider
            label="CONTRAST"
            value={contrast}
            onChange={setContrast}
            display={contrast > 0 ? `+${contrast.toFixed(1)}` : contrast.toFixed(1)}
          />
        </div>
      )}

      {/* モード切り替え */}
      {live && (
        <div className="flex items-center justify-center gap-2 px-6 pt-4 font-mono text-[10px] tracking-widest">
          <Pill active={mode === "color"} onClick={() => setMode("color")}>
            COLOR
          </Pill>
          <Pill active={mode === "bw"} onClick={() => setMode("bw")}>
            B&W
          </Pill>
          <Pill active={showRaw} onClick={() => setShowRaw(!showRaw)}>
            RAW
          </Pill>
        </div>
      )}

      {/* シャッター行 */}
      <div className="flex items-center justify-between px-10 py-5">
        <button
          onClick={onToggleFacing}
          disabled={!live}
          className="flex h-11 w-11 items-center justify-center rounded-full border border-white/60 text-white/80 transition-colors hover:bg-white hover:text-black disabled:opacity-30"
          aria-label="カメラ切り替え"
        >
          <FlipIcon />
        </button>

        <button
          onClick={onCapture}
          disabled={!live}
          aria-label="撮影"
          className="group relative h-[68px] w-[68px] rounded-full border border-white disabled:opacity-30"
        >
          <span className="absolute inset-[6px] rounded-full border border-white transition-colors group-active:bg-white" />
        </button>

        {/* 右側はバランス用のスペーサー */}
        <div className="h-11 w-11" />
      </div>
    </div>
  );
}

function ReviewControls({
  onRetake,
  onSave,
}: {
  onRetake: () => void;
  onSave: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-t border-white/40 px-8 py-6 font-mono text-sm tracking-widest">
      <button
        onClick={onRetake}
        className="flex-1 rounded-full border border-white/60 py-3 transition-colors hover:bg-white hover:text-black"
      >
        撮り直す
      </button>
      <button
        onClick={onSave}
        className="flex-1 rounded-full border border-white bg-white py-3 text-black transition-colors hover:bg-transparent hover:text-white"
      >
        保存
      </button>
    </div>
  );
}

function Slider({
  label,
  value,
  onChange,
  display,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  display: string;
}) {
  return (
    <label className="flex items-center gap-3 font-mono text-[10px] tracking-widest text-white/70">
      <span className="w-20 shrink-0">{label}</span>
      <input
        type="range"
        min={-1}
        max={1}
        step={0.1}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="nf-range flex-1"
      />
      <span className="w-8 shrink-0 text-right tabular-nums text-white/90">
        {display}
      </span>
    </label>
  );
}

function Pill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded-full border px-4 py-1.5 transition-colors ${
        active
          ? "border-white bg-white text-black"
          : "border-white/40 text-white/70 hover:border-white"
      }`}
    >
      {children}
    </button>
  );
}

function FlipIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 7h13l-2.5-2.5M3 7l2.5 2.5" />
      <path d="M21 17H8l2.5 2.5M21 17l-2.5-2.5" />
    </svg>
  );
}
