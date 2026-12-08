import { useState, useEffect, useRef, useCallback } from "react";
import * as THREE from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const NAS_ROOT = "/Shared/3D Printing";
const API = import.meta.env.VITE_API_URL || "";
const MATERIAL_COLOR = 0x9b9ea0;

/** Tools known to export Z-up */
const Z_UP_TOOLS = ["blender", "netfabb", "stlb atf", "openscad", "solidworks"];
/** Tools known to export Y-up */
const Y_UP_TOOLS = ["mw ", "meshmixer"];

/**
 * Read the 80-byte STL header to detect the source tool.
 * Returns true (Z-up), false (Y-up), or null (unknown — use geometry heuristic).
 */
function detectToolOrientation(buf: ArrayBuffer): boolean | null {
  const header = new TextDecoder("ascii", { fatal: false })
    .decode(new Uint8Array(buf, 0, Math.min(80, buf.byteLength)))
    .toLowerCase();

  for (const tool of Z_UP_TOOLS) {
    if (header.includes(tool)) return true;
  }
  for (const tool of Y_UP_TOOLS) {
    if (header.includes(tool)) return false;
  }
  return null; // unknown tool
}

/**
 * Use the bounding box to guess orientation:
 * If the geometry is taller in Z than Y, it's likely Z-up.
 */
function needsZUpRotation(buf: ArrayBuffer, geometry?: THREE.BufferGeometry): boolean {
  const fromTool = detectToolOrientation(buf);
  if (fromTool !== null) return fromTool;

  // Fallback: check bounding box — if Z extent > Y extent, it's Z-up
  if (geometry) {
    geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    const yExtent = box.max.y - box.min.y;
    const zExtent = box.max.z - box.min.z;
    return zExtent > yExtent;
  }

  return true; // last resort default
}

interface FileEntry {
  name: string;
  path: string;
  isdir: boolean;
  additional: { size: number; time: { mtime: number } };
}

type FileCategory = "model" | "image" | "text" | "other";

const MODEL_EXTS = /\.(stl|obj|3mf)$/i;
const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const TEXT_EXTS = /\.(txt|md|html?|css|json|xml|log|gcode|cfg|ini|conf)$/i;

function categorize(name: string): FileCategory {
  if (MODEL_EXTS.test(name)) return "model";
  if (IMAGE_EXTS.test(name)) return "image";
  if (TEXT_EXTS.test(name)) return "text";
  return "other";
}

function categoryIcon(cat: FileCategory, name: string): string {
  if (cat === "model") {
    if (/\.3mf$/i.test(name)) return "3mf";
    if (/\.obj$/i.test(name)) return "obj";
    return "stl";
  }
  if (cat === "image") return "img";
  if (cat === "text") return "txt";
  return "file";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// --- Three.js helpers ---

function clearModels(group: THREE.Group) {
  const toRemove = [...group.children];
  for (const c of toRemove) {
    group.remove(c);
    c.traverse((child) => {
      if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
      if ((child as THREE.Mesh).material) {
        const mat = (child as THREE.Mesh).material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat && typeof mat.dispose === "function") mat.dispose();
      }
    });
  }
}

function fitCamera(
  group: THREE.Group,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  controls: OrbitControls,
  restoreState?: ViewState | null,
) {
  const box = new THREE.Box3();
  if (group.children.length > 0) box.expandByObject(group);
  if (box.isEmpty()) return;

  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3()).length();
  camera.near = size / 100;
  camera.far = size * 100;

  // Sets a sensible default first, then overrides from saved state if present.
  camera.position.set(center.x, center.y + size * 0.5, center.z + size * 1.5);
  controls.target.copy(center);

  if (restoreState?.camPos && restoreState.camPos.length === 3) {
    camera.position.set(...restoreState.camPos);
  }
  if (restoreState?.camTarget && restoreState.camTarget.length === 3) {
    controls.target.set(...restoreState.camTarget);
  }

  // Orthographic camera: size the frustum to match the model bbox in view-space.
  // Use the bounding sphere diameter as a baseline so the model fills the view.
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as THREE.OrthographicCamera;
    const aspect = (ortho.right - ortho.left) / (ortho.top - ortho.bottom);
    const halfH = size * 0.55;  // a bit more than half the model size for breathing room
    const halfW = halfH * aspect;
    ortho.left = -halfW;
    ortho.right = halfW;
    ortho.top = halfH;
    ortho.bottom = -halfH;
    ortho.zoom = 1;
  }

  camera.updateProjectionMatrix();
  controls.update();

  const grid = scene.children.find((c) => c.userData.isGrid);
  if (grid) {
    const scale = size / 500;
    grid.scale.set(scale, scale, scale);
    grid.position.set(center.x, box.min.y, center.z);
  }
}

function makeMaterial() {
  return new THREE.MeshPhongMaterial({ color: MATERIAL_COLOR, specular: 0x111111, shininess: 5 });
}

// --- Hash routing helpers ---
//
// URL hash format: #model-viewer/<dir>?f=<filename>
//   - <dir> is the path relative to NAS_ROOT (no trailing slash)
//   - ?f=<filename> is optional; when present, restores the file selection
//     on page load (so refresh keeps your file open).

interface HashState {
  dirPath: string;
  fileName: string | null;
}

function getStateFromHash(): HashState {
  const hash = window.location.hash;
  const prefix = "#model-viewer";
  if (!hash.startsWith(prefix)) return { dirPath: NAS_ROOT, fileName: null };
  const rest = hash.slice(prefix.length);
  const [pathPart, queryPart] = rest.split("?");
  const decoded = decodeURIComponent(pathPart);
  const dirPath = (!decoded || decoded === "/") ? NAS_ROOT : NAS_ROOT + decoded;
  let fileName: string | null = null;
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    const f = params.get("f");
    if (f) fileName = decodeURIComponent(f);
  }
  return { dirPath, fileName };
}

function setHashState(dirPath: string, fileName: string | null) {
  const relative = dirPath.startsWith(NAS_ROOT) ? dirPath.slice(NAS_ROOT.length) : "";
  const base = `#model-viewer${relative || ""}`;
  const newHash = fileName ? `${base}?f=${encodeURIComponent(fileName)}` : base;
  if (window.location.hash !== newHash) {
    window.history.replaceState(null, "", newHash);
  }
}

// --- View state persistence (localStorage, keyed by file path) ---
//
// Saves camera orientation/zoom + 3MF view mode + explode factor so a refresh
// (or revisit) restores the exact viewing state. Camera state uses the
// renderer's world coords directly.

interface ViewState {
  camPos?: [number, number, number];        // camera.position
  camTarget?: [number, number, number];     // OrbitControls.target
  viewMode?: "assembly" | "plate";
  explode?: number;
}

function viewStateKey(filePath: string): string {
  return `mvp-view:${filePath}`;
}

function loadViewState(filePath: string): ViewState | null {
  try {
    const raw = localStorage.getItem(viewStateKey(filePath));
    if (!raw) return null;
    return JSON.parse(raw) as ViewState;
  } catch {
    return null;
  }
}

function saveViewState(filePath: string, state: ViewState) {
  try {
    localStorage.setItem(viewStateKey(filePath), JSON.stringify(state));
  } catch {
    // localStorage full or disabled — silently skip
  }
}

// --- Preview types ---

type PreviewMode = "none" | "model" | "image" | "text" | "gallery";

interface FileConfig {
  rotation?: [number, number, number];
  hidden?: boolean;
}

interface ViewerConfig {
  rotation?: [number, number, number]; // folder-level default rotation
  files?: Record<string, FileConfig>;  // per-file overrides, keyed by filename
}

async function loadViewerConfig(path: string): Promise<ViewerConfig> {
  try {
    const res = await fetch(`${API}/api/nas/viewer-config?path=${encodeURIComponent(path)}`);
    return await res.json();
  } catch {
    return {};
  }
}

async function saveViewerConfig(path: string, config: ViewerConfig) {
  try {
    await fetch(`${API}/api/nas/viewer-config?path=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
  } catch {
    // silently fail
  }
}

export function ModelViewerPage({ onBack }: { onBack: () => void }) {
  // Hydrate from URL hash on mount: directory + optional file selection
  const initialState = useRef(getStateFromHash());
  const [currentPath, setCurrentPath] = useState(initialState.current.dirPath);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(
    initialState.current.fileName
      ? `${initialState.current.dirPath}/${initialState.current.fileName}`
      : null,
  );
  // Marker: did we restore a file from URL on mount? If so, we trigger a
  // model load once the directory listing arrives (so we can match the file).
  const pendingDeepLink = useRef<string | null>(initialState.current.fileName);

  // Track the file we're currently viewing for view-state save/restore.
  // The controls 'change' listener reads from this ref so saves go to the
  // right localStorage key even though the listener was registered once.
  const activeFileRef = useRef<string | null>(selectedFile);
  useEffect(() => { activeFileRef.current = selectedFile; }, [selectedFile]);
  const [modelLoading, setModelLoading] = useState(false);
  const [loadProgress, setLoadProgress] = useState("");
  const [previewMode, setPreviewMode] = useState<PreviewMode>("none");
  const [textContent, setTextContent] = useState<string>("");
  const [imageUrls, setImageUrls] = useState<{ name: string; url: string }[]>([]);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [folderRotation, setFolderRotation] = useState<[number, number, number]>([0, 0, 0]);
  const [viewerConfig, setViewerConfig] = useState<ViewerConfig>({});
  const configRef = useRef<ViewerConfig>({});
  /** 3MF view mode: "assembly" uses model_settings <assemble> transforms (the
   *  parts in their assembled positions). "plate" uses the root <item> transforms
   *  (the print-plate layout). Defaults to assembly when any part has assemble
   *  metadata available. Backed by a ref so async loaders see the current value
   *  even when invoked via stale useCallback closures. */
  const [threeMfViewMode, setThreeMfViewMode] = useState<"assembly" | "plate">("assembly");
  const threeMfViewModeRef = useRef<"assembly" | "plate">("assembly");
  const [has3mfAssembly, setHas3mfAssembly] = useState(false);

  /** Click-to-pick: name of the part the user last clicked, plus a ref to the
   *  mesh so we can restore its material when a new pick happens. */
  const [pickedName, setPickedName] = useState<string | null>(null);
  const pickedMeshRef = useRef<THREE.Mesh | null>(null);

  /** Exploded-view slider: 0 = assembled, >0 = parts pushed radially outward
   *  from the assembly centroid. Each mesh stores its homePosition and
   *  explodeOffset in userData (populated after a 3MF assembly load). */
  const [explodeFactor, setExplodeFactor] = useState(0);

  /** Camera projection: "perspective" (default, photographic, distance shrinks
   *  things) or "orthographic" (parallel projection, distance preserved —
   *  better for inspecting geometric fits and alignments). */
  const [projectionMode, setProjectionMode] = useState<"perspective" | "orthographic">("perspective");

  // Save 3MF view mode + explode factor when they change. Camera state is
  // saved separately via the controls 'change' listener (debounced) in the
  // init effect, keyed by activeFileRef.
  useEffect(() => {
    const file = activeFileRef.current;
    if (!file) return;
    const prev = loadViewState(file) ?? {};
    saveViewState(file, { ...prev, viewMode: threeMfViewMode, explode: explodeFactor });
  }, [threeMfViewMode, explodeFactor]);

  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | THREE.OrthographicCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const saveViewNowRef = useRef<(() => void) | null>(null);
  const modelGroupRef = useRef<THREE.Group | null>(null);
  const frameRef = useRef<number>(0);
  const loadIdRef = useRef(0);

  /** Update config, save, and optionally reload models */
  const updateConfig = useCallback((updater: (cfg: ViewerConfig) => ViewerConfig, reload = false) => {
    const next = updater(configRef.current);
    configRef.current = next;
    setViewerConfig({ ...next });
    saveViewerConfig(currentPath, next);
    if (reload && modelGroupRef.current) {
      // Trigger model reload by bumping loadId
      loadIdRef.current++;
    }
  }, [currentPath]);

  const toggleFileHidden = useCallback((filename: string) => {
    updateConfig((cfg) => {
      const files = { ...cfg.files };
      const fc = { ...files[filename] };
      fc.hidden = !fc.hidden;
      files[filename] = fc;
      return { ...cfg, files };
    });
    // Reload assembly with updated visibility
    const group = modelGroupRef.current;
    if (group) {
      // Toggle visibility on already-loaded mesh
      const child = group.children.find((c) => c.userData.fileName === filename);
      if (child) {
        child.visible = !child.visible;
      }
    }
  }, [updateConfig]);

  /** Apply per-file rotation to a file's wrapper group */
  const applyFileRotation = useCallback((filename: string, rot: [number, number, number]) => {
    const group = modelGroupRef.current;
    if (!group) return;
    // Each file is wrapped: group > fileWrapper (per-file rot) > mesh (base rot + geometry)
    const wrapper = group.children.find((c) => c.userData.fileName === filename);
    if (wrapper) {
      wrapper.rotation.set(
        (rot[0] * Math.PI) / 180,
        (rot[1] * Math.PI) / 180,
        (rot[2] * Math.PI) / 180,
      );
    }
  }, []);

  const rotateFile = useCallback((filename: string, axis: number) => {
    updateConfig((cfg) => {
      const files = { ...cfg.files };
      const fc = { ...files[filename] };
      const rot: [number, number, number] = fc.rotation ? [...fc.rotation] : [0, 0, 0];
      rot[axis] = (rot[axis] + 90) % 360;
      fc.rotation = rot;
      files[filename] = fc;
      return { ...cfg, files };
    });
    const fileRot = configRef.current.files?.[filename]?.rotation || [0, 0, 0];
    applyFileRotation(filename, fileRot);
  }, [updateConfig, applyFileRotation]);

  const resetFileConfig = useCallback((filename: string) => {
    updateConfig((cfg) => {
      const files = { ...cfg.files };
      delete files[filename];
      return { ...cfg, files };
    });
    applyFileRotation(filename, [0, 0, 0]);
  }, [updateConfig, applyFileRotation]);

  const modelFiles = entries.filter((e) => !e.isdir && MODEL_EXTS.test(e.name));
  const imageFiles = entries.filter((e) => !e.isdir && IMAGE_EXTS.test(e.name));
  const textFiles = entries.filter((e) => !e.isdir && TEXT_EXTS.test(e.name));

  // --- Directory loading ---

  const loadDirectory = useCallback(async (path: string) => {
    setBrowserLoading(true);
    // Don't clobber a pending deep-link file selection; clear otherwise.
    if (!pendingDeepLink.current) setSelectedFile(null);
    setPreviewMode("none");
    setTextContent("");
    setImageUrls([]);
    setLightboxUrl(null);
    try {
      const res = await fetch(`${API}/api/nas/files?path=${encodeURIComponent(path)}`);
      const data = await res.json();
      if (Array.isArray(data)) {
        const sorted = [...data].sort((a: FileEntry, b: FileEntry) => {
          if (a.isdir !== b.isdir) return a.isdir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setEntries(sorted);
      }
    } catch {
      setEntries([]);
    }
    setBrowserLoading(false);
  }, []);

  // Keep URL hash in sync with current dir + selected file (so refresh restores)
  useEffect(() => {
    const fileName = selectedFile?.split("/").pop() ?? null;
    setHashState(currentPath, fileName);
  }, [currentPath, selectedFile]);

  useEffect(() => {
    loadDirectory(currentPath);
  }, [currentPath, loadDirectory]);

  // If the user navigates to a different directory than the deep-link's, give
  // up on the pending file selection (we won't find it elsewhere).
  const deepLinkDirRef = useRef<string>(initialState.current.dirPath);
  useEffect(() => {
    if (currentPath !== deepLinkDirRef.current) {
      pendingDeepLink.current = null;
    }
  }, [currentPath]);

  // --- Three.js init ---

  useEffect(() => {
    if (!mountRef.current) return;
    const mount = mountRef.current;
    const w = mount.clientWidth;
    const h = mount.clientHeight;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(w, h);
    renderer.setClearColor(0x1a1d27);
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 10000);
    camera.position.set(0, 150, 300);
    cameraRef.current = camera;

    scene.add(new THREE.AmbientLight(0xffffff, 0.6));
    const dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(1, 2, 3);
    scene.add(dir);
    scene.add(new THREE.DirectionalLight(0xffffff, 0.3).translateX(-1).translateY(-1).translateZ(-2));

    const grid = new THREE.GridHelper(500, 50, 0x2a2e3a, 0x2a2e3a);
    grid.userData.isGrid = true;
    scene.add(grid);

    const modelGroup = new THREE.Group();
    scene.add(modelGroup);
    modelGroupRef.current = modelGroup;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controlsRef.current = controls;

    // --- View state autosave ---
    // Persist camera position/target on user interaction END. OrbitControls'
    // 'change' event fires continuously during damping decay, so a debounced
    // 'change' handler never triggers. 'end' fires exactly once when the user
    // releases a drag/zoom — saves the final state without churn.
    const saveViewNow = () => {
      const file = activeFileRef.current;
      const cam = cameraRef.current;
      const ctrls = controlsRef.current;
      if (!file || !cam || !ctrls) return;
      const prev = loadViewState(file) ?? {};
      saveViewState(file, {
        ...prev,
        camPos: [cam.position.x, cam.position.y, cam.position.z],
        camTarget: [ctrls.target.x, ctrls.target.y, ctrls.target.z],
      });
    };
    saveViewNowRef.current = saveViewNow;
    controls.addEventListener("end", saveViewNow);

    // --- Click-to-pick handler ---
    // Down/up positions are tracked so we only fire a pick on a *click*, not
    // at the end of an orbit drag. >3 px movement = drag, ignore.
    const raycaster = new THREE.Raycaster();
    let downPos: { x: number; y: number } | null = null;

    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!downPos) return;
      const moved = Math.abs(e.clientX - downPos.x) + Math.abs(e.clientY - downPos.y);
      downPos = null;
      if (moved > 3) return;

      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -(((e.clientY - rect.top) / rect.height) * 2 - 1),
      );
      // Use the LIVE camera ref (could be perspective OR orthographic — they
      // swap when projectionMode changes). Capturing `camera` at init time
      // breaks the picker after a swap.
      const liveCam = cameraRef.current;
      if (!liveCam) return;
      raycaster.setFromCamera(ndc, liveCam);
      const group = modelGroupRef.current;
      if (!group) return;
      const hits = raycaster.intersectObjects(group.children, true);

      // Restore previous pick's emissive
      if (pickedMeshRef.current) {
        const prevMat = pickedMeshRef.current.material as THREE.MeshPhongMaterial;
        prevMat.emissive.setHex(0x000000);
        pickedMeshRef.current = null;
      }

      if (hits.length === 0) {
        setPickedName(null);
        return;
      }

      // Walk up to find the ancestor that owns the fileName label.
      let nameOwner: THREE.Object3D | null = hits[0].object;
      while (nameOwner && !nameOwner.userData.fileName) nameOwner = nameOwner.parent;
      const name = (nameOwner?.userData.fileName as string | undefined) ?? null;

      const hitMesh = hits[0].object as THREE.Mesh;
      if ((hitMesh as any).isMesh) {
        const mat = hitMesh.material as THREE.MeshPhongMaterial;
        mat.emissive.setHex(0x3a5fcc);
        pickedMeshRef.current = hitMesh;
      }
      setPickedName(name);
    };

    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    const animate = () => {
      frameRef.current = requestAnimationFrame(animate);
      const c = controlsRef.current;
      const cam = cameraRef.current;
      if (c && cam) {
        c.update();
        renderer.render(scene, cam);
      }
    };
    animate();

    const ro = new ResizeObserver(() => {
      const nw = mount.clientWidth;
      const nh = mount.clientHeight;
      const cam = cameraRef.current;
      if (cam) {
        if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
          (cam as THREE.PerspectiveCamera).aspect = nw / nh;
        } else {
          // Orthographic: scale frustum to maintain aspect ratio
          const ortho = cam as THREE.OrthographicCamera;
          const halfH = (ortho.top - ortho.bottom) / 2;
          const halfW = halfH * (nw / nh);
          ortho.left = -halfW;
          ortho.right = halfW;
        }
        cam.updateProjectionMatrix();
      }
      renderer.setSize(nw, nh);
    });
    ro.observe(mount);

    return () => {
      cancelAnimationFrame(frameRef.current);
      ro.disconnect();
      controls.removeEventListener("end", saveViewNow);
      controls.dispose();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.dispose();
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement);
    };
  }, []);

  // --- Model loaders ---

  const loadSingleModel = useCallback(async (filePath: string) => {
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const group = modelGroupRef.current;
    if (!scene || !camera || !controls || !group) return;

    loadIdRef.current++;
    clearModels(group);
    setModelLoading(true);
    setPreviewMode("model");
    setLoadProgress("");

    try {
      const cfg = configRef.current;
      const filename = filePath.split("/").pop() || "";

      if (/\.3mf$/i.test(filePath)) {
        await load3mfFile(filePath, group, scene, camera, controls);
      } else {
        const res = await fetch(`${API}/api/nas/download?path=${encodeURIComponent(filePath)}`);
        const buf = await res.arrayBuffer();

        let innerObj: THREE.Object3D;
        if (/\.obj$/i.test(filePath)) {
          const text = new TextDecoder().decode(buf);
          const obj = new OBJLoader().parse(text);
          obj.traverse((child) => {
            if ((child as THREE.Mesh).isMesh) {
              (child as THREE.Mesh).material = makeMaterial();
            }
          });
          obj.rotateX(-Math.PI / 2);
          innerObj = obj;
        } else {
          const geometry = new STLLoader().parse(buf);
          if (needsZUpRotation(buf, geometry)) geometry.rotateX(-Math.PI / 2);
          geometry.computeBoundingBox();
          geometry.center();
          geometry.computeVertexNormals();
          innerObj = new THREE.Mesh(geometry, makeMaterial());
        }

        // Center pivot for rotation
        const bbox = new THREE.Box3().setFromObject(innerObj);
        const center = bbox.getCenter(new THREE.Vector3());
        innerObj.position.sub(center);

        const wrapper = new THREE.Group();
        wrapper.position.copy(center);
        wrapper.add(innerObj);
        wrapper.userData.fileName = filename;

        const fileRot = cfg.files?.[filename]?.rotation;
        if (fileRot) {
          wrapper.rotation.set(
            (fileRot[0] * Math.PI) / 180,
            (fileRot[1] * Math.PI) / 180,
            (fileRot[2] * Math.PI) / 180,
          );
        }

        group.add(wrapper);
        fitCamera(group, scene, camera, controls, loadViewState(filePath));
      }
    } catch {
      // silently fail
    }
    setModelLoading(false);
  }, []);

  const load3mfFile = async (
    filePath: string,
    group: THREE.Group,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
    controls: OrbitControls,
  ) => {
    const thisLoadId = ++loadIdRef.current;
    setLoadProgress("extracting...");

    const manifestRes = await fetch(`${API}/api/3mf/extract?path=${encodeURIComponent(filePath)}`);
    const manifest = await manifestRes.json();
    if (manifest.error) throw new Error(manifest.error);

    const total = manifest.parts.length;
    let loaded = 0;
    const stlLoader = new STLLoader();

    // Update assembly-availability so the toolbar shows the toggle iff any part
    // has assemble metadata.
    const anyAssembly = manifest.parts.some(
      (p: any) => Array.isArray(p.assembleTransform) && p.assembleTransform.length === 12,
    );
    setHas3mfAssembly(anyAssembly);

    const BATCH_SIZE = 6;
    for (let i = 0; i < manifest.parts.length; i += BATCH_SIZE) {
      if (loadIdRef.current !== thisLoadId) return;
      const batch = manifest.parts.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (part: any, batchIdx: number) => {
          const partIdx = i + batchIdx;
          try {
            const res = await fetch(
              `${API}/api/3mf/part?path=${encodeURIComponent(filePath)}&index=${partIdx}`,
            );
            const buf = await res.arrayBuffer();
            if (loadIdRef.current !== thisLoadId) return;

            const geometry = stlLoader.parse(buf);
            geometry.computeVertexNormals();

            const mesh = new THREE.Mesh(geometry, makeMaterial());

            // Pick which transform to apply: assembly (Overview) takes precedence
            // when we have it AND the user has not switched to plate mode.
            // Read from the ref so the live value is seen even if this load was
            // initiated via a useCallback'd path with stale closures.
            const t = (threeMfViewModeRef.current === "assembly" && Array.isArray(part.assembleTransform)
              && part.assembleTransform.length === 12)
              ? part.assembleTransform
              : part.transform;
            // Z-up (authored coords in 3MF) → Y-up (renderer convention).
            // We apply this conversion once, at the mesh level, AFTER the
            // authored transform. Critical: the geometry is left in its
            // original Z-up local frame so that the authored transform
            // (which was computed in Z-up world space) composes correctly.
            const rot = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
            if (t && t.length === 12) {
              const m = new THREE.Matrix4();
              // 3MF stores: m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz
              m.set(
                t[0], t[1], t[2], t[9],
                t[3], t[4], t[5], t[10],
                t[6], t[7], t[8], t[11],
                0, 0, 0, 1,
              );
              // World_Yup = R_zy * (T_authored * V_local)
              mesh.applyMatrix4(rot.clone().multiply(m));
            } else {
              // No 3MF transform — just convert Z-up local to Y-up.
              mesh.applyMatrix4(rot);
            }

            mesh.userData.fileName = part.name;
            group.add(mesh);
          } catch {
            // skip
          }
          loaded++;
          setLoadProgress(`${loaded} / ${total}`);
        }),
      );
    }

    // Exploded-view metadata: compute each mesh's world-space bbox center,
    // convert to modelGroup-local, and store its outward direction (own-center
    // minus assembly-center). Slider in the toolbar will scale these offsets.
    if (loadIdRef.current === thisLoadId) {
      const meshes: THREE.Mesh[] = [];
      const centers: THREE.Vector3[] = [];
      for (const child of group.children) {
        if ((child as THREE.Mesh).isMesh) {
          const box = new THREE.Box3().setFromObject(child);
          const c = box.getCenter(new THREE.Vector3());
          group.worldToLocal(c);
          meshes.push(child as THREE.Mesh);
          centers.push(c);
        }
      }
      if (meshes.length > 0) {
        const overall = new THREE.Vector3();
        for (const c of centers) overall.add(c);
        overall.divideScalar(centers.length);
        for (let k = 0; k < meshes.length; k++) {
          meshes[k].userData.homePosition = meshes[k].position.clone();
          meshes[k].userData.explodeOffset = centers[k].clone().sub(overall);
        }
      }
      // Reset any previous pick highlight (meshes were re-created)
      pickedMeshRef.current = null;
      setPickedName(null);
    }

    if (loadIdRef.current === thisLoadId) {
      // Restore camera state (if saved) for this 3MF after fitCamera defaults.
      fitCamera(group, scene, camera, controls, loadViewState(filePath));
    }
  };

  const loadAllModels = useCallback(
    async (files: FileEntry[]) => {
      const scene = sceneRef.current;
      const camera = cameraRef.current;
      const controls = controlsRef.current;
      const group = modelGroupRef.current;
      const cfg = configRef.current;
      if (!scene || !camera || !controls || !group || files.length === 0) return;

      // Auto-load STL/OBJ only. 3MFs are archives and may be large/multi-part
      // assemblies — the user opens them explicitly by clicking the file.
      const stlObjFiles = files.filter((f) => /\.(stl|obj)$/i.test(f.name));

      // Filter out hidden files
      const visibleFiles = stlObjFiles.filter((f) => !cfg.files?.[f.name]?.hidden);
      if (visibleFiles.length === 0 && stlObjFiles.length > 0) {
        // All hidden — show empty but set model mode
        clearModels(group);
        setPreviewMode("model");
        return;
      }
      if (visibleFiles.length === 0) return;

      const thisLoadId = ++loadIdRef.current;
      clearModels(group);
      setModelLoading(true);
      setPreviewMode("model");
      setSelectedFile(null);

      const stlLoader = new STLLoader();
      const objLoader = new OBJLoader();
      const total = visibleFiles.length;
      let loaded = 0;

      let rotateZUp: boolean | null = null;

      const BATCH_SIZE = 6;
      for (let i = 0; i < visibleFiles.length; i += BATCH_SIZE) {
        if (loadIdRef.current !== thisLoadId) return;
        const batch = visibleFiles.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (entry) => {
            try {
              const res = await fetch(`${API}/api/nas/download?path=${encodeURIComponent(entry.path)}`);
              const buf = await res.arrayBuffer();
              if (loadIdRef.current !== thisLoadId) return;

              // Inner object has base rotation (Z-up correction)
              let innerObj: THREE.Object3D;
              if (/\.obj$/i.test(entry.name)) {
                const text = new TextDecoder().decode(buf);
                const obj = objLoader.parse(text);
                obj.traverse((child) => {
                  if ((child as THREE.Mesh).isMesh) (child as THREE.Mesh).material = makeMaterial();
                });
                obj.rotateX(-Math.PI / 2);
                innerObj = obj;
              } else {
                const geometry = stlLoader.parse(buf);
                if (rotateZUp === null) rotateZUp = needsZUpRotation(buf, geometry);
                if (rotateZUp) geometry.rotateX(-Math.PI / 2);
                geometry.computeVertexNormals();
                innerObj = new THREE.Mesh(geometry, makeMaterial());
              }

              // Compute the object's center so rotation happens around it
              const bbox = new THREE.Box3().setFromObject(innerObj);
              const center = bbox.getCenter(new THREE.Vector3());

              // Offset inner object so its center is at wrapper's origin
              innerObj.position.sub(center);

              // Wrapper sits at the object's original center
              // — rotation now orbits around the object's own center
              const wrapper = new THREE.Group();
              wrapper.position.copy(center);
              wrapper.add(innerObj);
              wrapper.userData.fileName = entry.name;

              // Apply per-file rotation to wrapper (rotates around object center)
              const fileRot = cfg.files?.[entry.name]?.rotation;
              if (fileRot) {
                wrapper.rotation.set(
                  (fileRot[0] * Math.PI) / 180,
                  (fileRot[1] * Math.PI) / 180,
                  (fileRot[2] * Math.PI) / 180,
                );
              }

              group.add(wrapper);
            } catch { /* skip */ }
            loaded++;
            setLoadProgress(`${loaded} / ${total}`);
          }),
        );
      }

      if (loadIdRef.current === thisLoadId) {
        fitCamera(group, scene, camera, controls);
        setModelLoading(false);
        setLoadProgress("");
      }
    },
    [],
  );

  // --- Swap camera type when projectionMode changes ---
  // Creates the requested camera type, copies pos/quaternion/target from the
  // outgoing camera so the view stays the same on switch, and rebuilds
  // OrbitControls (it's bound to a camera instance internally).
  useEffect(() => {
    const mount = mountRef.current;
    const renderer = rendererRef.current;
    const oldCam = cameraRef.current;
    const oldCtrls = controlsRef.current;
    const saveViewNow = saveViewNowRef.current;
    if (!mount || !renderer || !oldCam || !oldCtrls || !saveViewNow) return;

    // If the active camera already matches the requested mode, nothing to do.
    const wantPersp = projectionMode === "perspective";
    const isPersp = (oldCam as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    if (wantPersp === isPersp) return;

    const w = mount.clientWidth;
    const h = mount.clientHeight;
    const distance = oldCam.position.distanceTo(oldCtrls.target);

    let newCam: THREE.PerspectiveCamera | THREE.OrthographicCamera;
    if (wantPersp) {
      newCam = new THREE.PerspectiveCamera(45, w / h, oldCam.near, oldCam.far);
    } else {
      // Frustum sized so the orthographic view matches the perspective view
      // at the current camera-to-target distance (no apparent jump on switch).
      const halfH = distance * Math.tan(Math.PI / 8); // half of 45° FoV
      const halfW = halfH * (w / h);
      newCam = new THREE.OrthographicCamera(-halfW, halfW, halfH, -halfH, oldCam.near, oldCam.far);
    }
    newCam.position.copy(oldCam.position);
    newCam.quaternion.copy(oldCam.quaternion);
    newCam.updateProjectionMatrix();

    oldCtrls.removeEventListener("end", saveViewNow);
    oldCtrls.dispose();

    const newCtrls = new OrbitControls(newCam, renderer.domElement);
    newCtrls.enableDamping = true;
    newCtrls.dampingFactor = 0.05;
    newCtrls.target.copy(oldCtrls.target);
    newCtrls.addEventListener("end", saveViewNow);
    newCtrls.update();

    cameraRef.current = newCam;
    controlsRef.current = newCtrls;
  }, [projectionMode]);

  // --- Apply exploded-view factor ---
  // Each 3MF-assembly mesh has userData.{homePosition, explodeOffset} set
  // after load. We scale the offset by the slider value and translate.
  useEffect(() => {
    const group = modelGroupRef.current;
    if (!group) return;
    for (const child of group.children) {
      const home = (child.userData.homePosition as THREE.Vector3 | undefined);
      const off = (child.userData.explodeOffset as THREE.Vector3 | undefined);
      if (home && off) {
        child.position.copy(home).add(off.clone().multiplyScalar(explodeFactor));
      }
    }
  }, [explodeFactor]);

  // --- Apply folder rotation to model group ---

  useEffect(() => {
    const group = modelGroupRef.current;
    if (!group) return;
    const [rx, ry, rz] = folderRotation;
    group.rotation.set(
      (rx * Math.PI) / 180,
      (ry * Math.PI) / 180,
      (rz * Math.PI) / 180,
    );
    // Re-fit camera after rotation
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (scene && camera && controls && group.children.length > 0) {
      fitCamera(group, scene, camera, controls);
    }
  }, [folderRotation]);

  // --- Auto-load on directory change ---

  useEffect(() => {
    if (browserLoading) return;

    // Load viewer config, then load models with config applied
    loadViewerConfig(currentPath).then((config) => {
      configRef.current = config;
      setViewerConfig(config);
      setFolderRotation(config.rotation || [0, 0, 0]);

      // Deep-link restoration: if URL specified a file, find it in the listing
      // and load just that file. The effect can fire BEFORE the directory has
      // loaded (entries empty, browserLoading hasn't flipped to true yet), so
      // only CONSUME pendingDeepLink on a successful match — otherwise wait
      // for the next firing when entries arrive.
      if (pendingDeepLink.current) {
        const wantedName = pendingDeepLink.current;
        const match = modelFiles.find((f) => f.name === wantedName);
        if (match) {
          pendingDeepLink.current = null;
          // Restore mode + explode from saved state before triggering the load.
          const saved = loadViewState(match.path);
          if (saved?.viewMode) {
            threeMfViewModeRef.current = saved.viewMode;
            setThreeMfViewMode(saved.viewMode);
          }
          if (typeof saved?.explode === "number") setExplodeFactor(saved.explode);
          loadSingleModel(match.path);
          return;
        }
        // No match yet — leave pendingDeepLink set; we'll retry when more
        // entries arrive. (Cleared in the currentPath-change effect below
        // if the user navigates somewhere else.)
      }

      // Auto-load models if present (only STL/OBJ; 3MFs require explicit click)
      if (modelFiles.length > 0) {
        loadAllModels(modelFiles);
        return;
      }
    });

    // Show image gallery if images present (no config needed)
    if (imageFiles.length > 0 && modelFiles.length === 0) {
      const urls = imageFiles.map((f) => ({
        name: f.name,
        url: `${API}/api/nas/download?path=${encodeURIComponent(f.path)}`,
      }));
      setImageUrls(urls);
      setPreviewMode("gallery");
      return;
    }

    // Clear viewer
    setPreviewMode("none");
    if (modelGroupRef.current) clearModels(modelGroupRef.current);
  }, [entries, browserLoading, loadAllModels, loadSingleModel]);

  // --- File click handlers ---

  const handleFileClick = useCallback((entry: FileEntry) => {
    if (entry.isdir) {
      setCurrentPath(entry.path);
      return;
    }

    const cat = categorize(entry.name);
    setSelectedFile(entry.path);

    if (cat === "model") {
      // Restore saved view state for this file BEFORE the load fires, so the
      // 3MF assembly transforms use the right view mode and the right explode
      // factor. Camera state is applied later inside fitCamera.
      const saved = loadViewState(entry.path);
      if (saved?.viewMode) {
        threeMfViewModeRef.current = saved.viewMode;
        setThreeMfViewMode(saved.viewMode);
      }
      if (typeof saved?.explode === "number") {
        setExplodeFactor(saved.explode);
      }
      loadIdRef.current++;
      loadSingleModel(entry.path);
    } else if (cat === "image") {
      setPreviewMode("image");
      setLightboxUrl(`${API}/api/nas/download?path=${encodeURIComponent(entry.path)}`);
    } else if (cat === "text") {
      setPreviewMode("text");
      fetch(`${API}/api/nas/download?path=${encodeURIComponent(entry.path)}`)
        .then((r) => r.text())
        .then(setTextContent)
        .catch(() => setTextContent("Failed to load file"));
    }
  }, [loadSingleModel]);

  // --- Render ---

  const breadcrumbs = currentPath.replace(NAS_ROOT, "").split("/").filter(Boolean);
  const showCanvas = previewMode === "model" || previewMode === "none";

  return (
    <div className="mvp-page">
      <div className="bsp-header">
        <button className="bsp-back" onClick={onBack}>&larr; Back</button>
        <h2>3D Model Viewer</h2>
      </div>

      <div className="mvp-layout">
        {/* File Browser */}
        <div className="mvp-sidebar">
          <div className="mvp-breadcrumb">
            <span className="mvp-crumb" onClick={() => setCurrentPath(NAS_ROOT)}>
              3D Printing
            </span>
            {breadcrumbs.map((seg, i) => {
              const path = NAS_ROOT + "/" + breadcrumbs.slice(0, i + 1).join("/");
              return (
                <span key={path}>
                  <span className="mvp-crumb-sep">/</span>
                  <span className="mvp-crumb" onClick={() => setCurrentPath(path)}>
                    {decodeURIComponent(seg)}
                  </span>
                </span>
              );
            })}
          </div>

          {modelLoading && loadProgress && (
            <div className="mvp-load-all">
              <div className="mvp-load-status">Loading {loadProgress}...</div>
            </div>
          )}

          {currentPath !== NAS_ROOT && (
            <div
              className="mvp-file-item"
              onClick={() => {
                const parent = currentPath.substring(0, currentPath.lastIndexOf("/"));
                setCurrentPath(parent || NAS_ROOT);
              }}
            >
              <span className="mvp-file-icon">..</span>
              <span className="mvp-file-name">(up)</span>
            </div>
          )}

          {browserLoading && <div className="mvp-empty-hint">Loading...</div>}

          {entries.map((entry) => {
            const cat = entry.isdir ? "other" : categorize(entry.name);
            const isModel = cat === "model";
            const fileConf = viewerConfig.files?.[entry.name];
            const isHidden = fileConf?.hidden ?? false;
            return (
              <div
                key={entry.path}
                className={`mvp-file-item ${selectedFile === entry.path ? "selected" : ""} ${isHidden ? "mvp-file-hidden" : ""}`}
                onClick={() => handleFileClick(entry)}
              >
                {isModel && previewMode === "model" && (
                  <button
                    className={`mvp-vis-btn ${isHidden ? "hidden" : ""}`}
                    title={isHidden ? "Show in assembly" : "Hide from assembly"}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFileHidden(entry.name);
                    }}
                  >
                    {isHidden ? "\u25CB" : "\u25CF"}
                  </button>
                )}
                <span className="mvp-file-icon">
                  {entry.isdir ? "dir" : categoryIcon(cat, entry.name)}
                </span>
                <span className="mvp-file-name">{entry.name}</span>
                {!entry.isdir && (
                  <span className="mvp-file-size">{formatSize(entry.additional.size)}</span>
                )}
              </div>
            );
          })}

          {!browserLoading && entries.length === 0 && (
            <div className="mvp-empty-hint" style={{ position: "relative" }}>
              No files found
            </div>
          )}
        </div>

        {/* Viewer Area */}
        <div className="mvp-viewer">
          {/* Rotation controls */}
          {showCanvas && previewMode === "model" && (() => {
            const selName = selectedFile?.split("/").pop();
            const isFileSelected = selName && MODEL_EXTS.test(selName);
            const target = isFileSelected ? selName : null;
            const curRot = target
              ? (viewerConfig.files?.[target]?.rotation || [0, 0, 0])
              : folderRotation;
            const label = target ? target : "Folder";
            const hasRot = curRot[0] !== 0 || curRot[1] !== 0 || curRot[2] !== 0;

            return (
              <div className="mvp-rotate-bar">
                <button
                  className="mvp-rotate-btn"
                  title="Toggle between perspective (default) and orthographic projection. Orthographic makes parallel lines stay parallel — useful for verifying geometric fits."
                  onClick={() => setProjectionMode(projectionMode === "perspective" ? "orthographic" : "perspective")}
                  style={{ marginRight: 12 }}
                >
                  {projectionMode === "perspective" ? "Persp" : "Ortho"}
                </button>
                {has3mfAssembly && (
                  <>
                    <span className="mvp-rotate-label">View:</span>
                    <button
                      className="mvp-rotate-btn"
                      title="Toggle between assembled-pose view and print-plate-layout view"
                      onClick={() => {
                        const next = threeMfViewMode === "assembly" ? "plate" : "assembly";
                        threeMfViewModeRef.current = next;   // make new value visible to in-flight/stale loaders
                        setThreeMfViewMode(next);            // re-render UI
                        // Reload the 3MF so transforms apply
                        if (selectedFile && /\.3mf$/i.test(selectedFile)) {
                          loadSingleModel(selectedFile);
                        } else {
                          loadAllModels(modelFiles);
                        }
                      }}
                    >
                      {threeMfViewMode === "assembly" ? "Assembly ▾" : "Plate ▾"}
                    </button>
                    <span className="mvp-rotate-label" style={{ marginLeft: 12 }}>Explode:</span>
                    <input
                      type="range"
                      min="0"
                      max="2"
                      step="0.05"
                      value={explodeFactor}
                      onChange={(e) => setExplodeFactor(parseFloat(e.target.value))}
                      title="Push parts outward from assembly centroid"
                      style={{ width: 100 }}
                    />
                    <span className="mvp-rotate-label" style={{ marginLeft: 12 }}>{label}:</span>
                  </>
                )}
                {!has3mfAssembly && (
                  <span className="mvp-rotate-label">{label}:</span>
                )}
                {(["X", "Y", "Z"] as const).map((axis, i) => (
                  <button
                    key={axis}
                    className="mvp-rotate-btn"
                    title={`Rotate ${label} 90° around ${axis}`}
                    onClick={() => {
                      if (target) {
                        rotateFile(target, i);
                      } else {
                        const next: [number, number, number] = [...folderRotation];
                        next[i] = (next[i] + 90) % 360;
                        setFolderRotation(next);
                        updateConfig((cfg) => ({ ...cfg, rotation: next }));
                      }
                    }}
                  >
                    {axis}+90
                  </button>
                ))}
                {hasRot && (
                  <button
                    className="mvp-rotate-btn mvp-rotate-reset"
                    onClick={() => {
                      if (target) {
                        resetFileConfig(target);
                        // Reload to reset the mesh rotation
                        loadAllModels(modelFiles);
                      } else {
                        setFolderRotation([0, 0, 0]);
                        updateConfig((cfg) => ({ ...cfg, rotation: [0, 0, 0] }));
                      }
                    }}
                  >
                    Reset
                  </button>
                )}
                {hasRot && (
                  <span className="mvp-rotate-info">
                    {curRot.map((v, i) => v !== 0 ? `${["X","Y","Z"][i]}:${v}°` : null).filter(Boolean).join(" ")}
                  </span>
                )}
              </div>
            );
          })()}
          {/* 3D Canvas — always mounted, hidden when not in model mode */}
          <div ref={mountRef} className="mvp-canvas" style={{ display: showCanvas ? "block" : "none" }} />

          {/* Picked-part label (shown when user clicks a mesh) */}
          {pickedName && showCanvas && previewMode === "model" && (
            <div
              style={{
                position: "absolute",
                bottom: 16,
                left: 16,
                padding: "6px 10px",
                background: "rgba(20, 22, 28, 0.85)",
                color: "#e0e4ec",
                border: "1px solid #3a3f4d",
                borderRadius: 4,
                fontSize: 13,
                fontFamily: "monospace",
                pointerEvents: "none",
                maxWidth: "70%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={pickedName}
            >
              {pickedName}
            </div>
          )}

          {previewMode === "none" && !modelLoading && (
            <div className="mvp-empty-hint">Navigate to a folder to preview files</div>
          )}
          {modelLoading && previewMode === "model" && !loadProgress && (
            <div className="mvp-empty-hint">Loading model...</div>
          )}

          {/* Image lightbox */}
          {previewMode === "image" && lightboxUrl && (
            <div className="mvp-image-preview">
              <img src={lightboxUrl} alt="" />
            </div>
          )}

          {/* Text preview */}
          {previewMode === "text" && (
            <div className="mvp-text-preview">
              <pre>{textContent}</pre>
            </div>
          )}

          {/* Image gallery */}
          {previewMode === "gallery" && (
            <div className="mvp-gallery">
              {imageUrls.map((img) => (
                <div
                  key={img.name}
                  className="mvp-gallery-item"
                  onClick={() => {
                    setPreviewMode("image");
                    setLightboxUrl(img.url);
                    setSelectedFile(img.name);
                  }}
                >
                  <img src={img.url} alt={img.name} loading="lazy" />
                  <span className="mvp-gallery-name">{img.name}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
