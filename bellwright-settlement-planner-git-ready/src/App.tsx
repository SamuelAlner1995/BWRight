import {
  CSSProperties,
  ChangeEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  WheelEvent as ReactWheelEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BuildingDefinition,
  BuildingCapacityEntry,
  BuildingCapacityLibrary,
  BuildingLibraryFile,
  BuildingCostEntry,
  BuildingCostLibrary,
  MaterialTierEntry,
  MaterialTierLibrary,
  MaterialTierStatus,
  PlannerProject,
  PlacedObject,
  ProjectLayer,
  SerializedImageAsset,
  TerrainLayerKey,
  ValidationState,
} from "./types";
import defaultBuildingLibrary from "./data/buildings.json";
import defaultBuildingCapacities from "./data/building-capacities.json";
import defaultBuildingCosts from "./data/building-costs.json";
import defaultMaterialTiers from "./data/material-tiers.json";
import { clearStoredProject, loadStoredProject, saveStoredProject } from "./storage";

const LEGACY_STORAGE_KEY = "bellwright-settlement-planner/project-v1";

const STARTER_LIBRARY = defaultBuildingLibrary as BuildingLibraryFile;
const BUILDING_CAPACITY_LIBRARY = defaultBuildingCapacities as BuildingCapacityLibrary;
const BUILDING_COST_LIBRARY = defaultBuildingCosts as BuildingCostLibrary;
const MATERIAL_TIER_LIBRARY = defaultMaterialTiers as MaterialTierLibrary;

const LAYER_META: Record<TerrainLayerKey, { label: string; description: string }> = {
  buildableMask: { label: "Buildable", description: "Allowed terrain mask; missing coverage becomes a warning." },
  waterMask: { label: "Water", description: "Forbidden terrain for buildings." },
  slopeMask: { label: "Steep", description: "Warns when footprints overlap steep terrain." },
  blockedMask: { label: "Blocked", description: "Hard exclusion zones." },
};

const defaultLayer = (mode: ProjectLayer["mode"], opacity = 0.35): ProjectLayer => ({
  asset: null,
  visible: true,
  opacity,
  mode,
});

const createEmptyProject = (): PlannerProject => ({
  map: {
    source: null,
    metersPerPixel: 1,
  },
  settings: {
    toleranceMeters: 3,
    spacingBufferMeters: 1.5,
    showCoordinateGrid: true,
    gridSquareMeters: 25,
    uiScale: 1,
  },
  layers: {
    buildableMask: defaultLayer("allow", 0.25),
    waterMask: defaultLayer("forbid", 0.2),
    slopeMask: defaultLayer("warn", 0.2),
    blockedMask: defaultLayer("forbid", 0.25),
  },
  objects: [],
});

const normalizeProject = (input: PlannerProject): PlannerProject => {
  const empty = createEmptyProject();

  return {
    ...empty,
    ...input,
    map: {
      ...empty.map,
      ...input.map,
    },
    settings: {
      ...empty.settings,
      ...input.settings,
    },
    layers: {
      buildableMask: {
        ...empty.layers.buildableMask,
        ...input.layers?.buildableMask,
      },
      waterMask: {
        ...empty.layers.waterMask,
        ...input.layers?.waterMask,
      },
      slopeMask: {
        ...empty.layers.slopeMask,
        ...input.layers?.slopeMask,
      },
      blockedMask: {
        ...empty.layers.blockedMask,
        ...input.layers?.blockedMask,
      },
    },
    objects: input.objects ?? empty.objects,
  };
};

interface LoadedImage {
  asset: SerializedImageAsset;
  image: HTMLImageElement;
}

interface CalibrationPoint {
  x: number;
  y: number;
}

interface ViewportState {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

interface DragState {
  ids: string[];
  anchor: CalibrationPoint;
  origins: Record<string, CalibrationPoint>;
}

interface SelectionBoxState {
  start: CalibrationPoint;
  current: CalibrationPoint;
  append: boolean;
}

type InteractionMode = "select" | "place" | "calibrate";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const distance = (a: CalibrationPoint, b: CalibrationPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const uid = () => crypto.randomUUID();
const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable);

const loadImageAsset = (asset: SerializedImageAsset) =>
  new Promise<LoadedImage>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ asset, image });
    image.onerror = () => reject(new Error(`Unable to load ${asset.name}`));
    image.src = asset.dataUrl;
  });

const readFileAsAsset = (file: File) =>
  new Promise<SerializedImageAsset>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const image = new Image();
      image.onload = () =>
        resolve({
          name: file.name,
          dataUrl: reader.result as string,
          width: image.width,
          height: image.height,
        });
      image.onerror = () => reject(new Error(`Unable to load ${file.name}`));
      image.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error(`Unable to read ${file.name}`));
    reader.readAsDataURL(file);
  });

const getObjectCorners = (object: PlacedObject, metersPerPixel: number) => {
  const halfWidth = object.widthMeters / metersPerPixel / 2;
  const halfHeight = object.heightMeters / metersPerPixel / 2;
  const radians = toRadians(object.rotation);
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const corners = [
    { x: -halfWidth, y: -halfHeight },
    { x: halfWidth, y: -halfHeight },
    { x: halfWidth, y: halfHeight },
    { x: -halfWidth, y: halfHeight },
  ];

  return corners.map((corner) => ({
    x: object.x + corner.x * cos - corner.y * sin,
    y: object.y + corner.x * sin + corner.y * cos,
  }));
};

const getAxisAlignedBounds = (points: { x: number; y: number }[]) => {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    minX: Math.floor(Math.min(...xs)),
    maxX: Math.ceil(Math.max(...xs)),
    minY: Math.floor(Math.min(...ys)),
    maxY: Math.ceil(Math.max(...ys)),
  };
};

const boundsIntersect = (
  a: { minX: number; maxX: number; minY: number; maxY: number },
  b: { minX: number; maxX: number; minY: number; maxY: number },
) => !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);

const formatDistanceLabel = (meters: number) => {
  if (meters >= 1000) {
    const kilometers = meters / 1000;
    const rounded = kilometers >= 10 ? kilometers.toFixed(0) : Number.isInteger(kilometers) ? kilometers.toFixed(0) : kilometers.toFixed(1);
    return `${rounded} km`;
  }
  return `${meters >= 10 ? meters.toFixed(0) : meters.toFixed(1).replace(/\.0$/, "")} m`;
};

const getScaleBar = (metersPerPixel: number, zoom: number, targetPx = 150, minPx = 96, maxPx = 220) => {
  const safeMetersPerPixel = Math.max(metersPerPixel, 0.000001);
  const rawMeters = (targetPx / Math.max(zoom, 0.000001)) * safeMetersPerPixel;
  const basePower = Math.floor(Math.log10(Math.max(rawMeters, 0.000001)));
  const multipliers = [1, 2, 2.5, 5];
  const candidates: { meters: number; pixels: number }[] = [];

  for (let power = basePower - 2; power <= basePower + 2; power += 1) {
    const magnitude = 10 ** power;
    for (const multiplier of multipliers) {
      const meters = multiplier * magnitude;
      const pixels = (meters / safeMetersPerPixel) * zoom;
      candidates.push({ meters, pixels });
    }
  }

  const ranked = candidates.sort((a, b) => {
    const aPenalty = a.pixels < minPx || a.pixels > maxPx ? 1000 : 0;
    const bPenalty = b.pixels < minPx || b.pixels > maxPx ? 1000 : 0;
    return Math.abs(a.pixels - targetPx) + aPenalty - (Math.abs(b.pixels - targetPx) + bPenalty);
  });

  const best = ranked[0] ?? { meters: rawMeters, pixels: targetPx };
  return {
    meters: best.meters,
    pixels: clamp(best.pixels, 72, 240),
    label: formatDistanceLabel(best.meters),
  };
};

const pointInPolygon = (point: { x: number; y: number }, polygon: { x: number; y: number }[]) => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersects =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
};

const sampleCoverage = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  polygon: { x: number; y: number }[],
) => {
  const bounds = getAxisAlignedBounds(polygon);
  const minX = clamp(bounds.minX, 0, width - 1);
  const maxX = clamp(bounds.maxX, 0, width - 1);
  const minY = clamp(bounds.minY, 0, height - 1);
  const maxY = clamp(bounds.maxY, 0, height - 1);
  if (minX > maxX || minY > maxY) return 0;

  const imageData = ctx.getImageData(minX, minY, maxX - minX + 1, maxY - minY + 1).data;
  let total = 0;
  let active = 0;

  for (let y = minY; y <= maxY; y += 3) {
    for (let x = minX; x <= maxX; x += 3) {
      if (!pointInPolygon({ x, y }, polygon)) continue;
      total += 1;
      const localX = x - minX;
      const localY = y - minY;
      const index = (localY * (maxX - minX + 1) + localX) * 4;
      const alpha = imageData[index + 3];
      const brightness = (imageData[index] + imageData[index + 1] + imageData[index + 2]) / 3;
      if (alpha > 32 && brightness > 32) {
        active += 1;
      }
    }
  }

  return total === 0 ? 0 : active / total;
};

const rectsOverlap = (a: PlacedObject, b: PlacedObject, metersPerPixel: number, spacingBufferMeters: number) => {
  const aBounds = getAxisAlignedBounds(getObjectCorners(a, metersPerPixel));
  const bBounds = getAxisAlignedBounds(getObjectCorners(b, metersPerPixel));
  const bufferPx = spacingBufferMeters / metersPerPixel;
  return !(
    aBounds.maxX + bufferPx < bBounds.minX ||
    aBounds.minX - bufferPx > bBounds.maxX ||
    aBounds.maxY + bufferPx < bBounds.minY ||
    aBounds.minY - bufferPx > bBounds.maxY
  );
};

const getStatusPriority = (status: ValidationState) => {
  if (status === "invalid") return 3;
  if (status === "warning") return 2;
  return 1;
};

const downloadBlob = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
};

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const normalizeNameKey = (value: string) => value.trim().toLowerCase();

const formatBuildCostStatus = (status: BuildingCostEntry["status"]) => {
  if (status === "no-cost") return "No cost";
  return status.charAt(0).toUpperCase() + status.slice(1);
};

const formatBuildingCostDisplayName = (name: string, status: BuildingCostEntry["status"] | "unknown") => {
  if (status === "sourced") return `${name} [Costs]`;
  if (status === "no-cost") return `${name} [No Cost]`;
  if (status === "partial") return `${name} [Partial Costs]`;
  return `${name} [Costs Unknown]`;
};

const MATERIAL_TIER_LABELS: Record<MaterialTierStatus, string> = {
  tier1: "Tier 1",
  tier2: "Tier 2",
  tier3: "Tier 3",
  special: "Special",
  unknown: "Unknown",
};

const MATERIAL_TIER_ORDER: MaterialTierStatus[] = ["tier1", "tier2", "tier3", "special", "unknown"];

const formatMaterialTier = (tier: MaterialTierStatus) => MATERIAL_TIER_LABELS[tier];

const formatKnownTotal = (label: string, total: number, unknownCount: number) =>
  unknownCount > 0 ? `${label} ${total}+ (${unknownCount} unknown)` : `${label} ${total}`;

const slugifyFilePart = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/g, "")
    .replace(/-+$/g, "");

const buildExcelTableHtml = (caption: string, headers: string[], rows: string[][], linkColumnIndexes: number[] = []) => {
  const linkColumns = new Set(linkColumnIndexes);
  const bodyRows = rows
    .map(
      (cells) =>
        `<tr>${cells
          .map((cell, index) =>
            linkColumns.has(index) && cell
              ? `<td><a href="${escapeHtml(cell)}">${escapeHtml(cell)}</a></td>`
              : `<td>${escapeHtml(cell)}</td>`,
          )
          .join("")}</tr>`,
    )
    .join("");

  return `<table>
    <caption>${escapeHtml(caption)}</caption>
    <thead>
      <tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")}</tr>
    </thead>
    <tbody>${bodyRows}</tbody>
  </table>`;
};

const buildExcelWorkbookHtml = (caption: string, headers: string[], rows: string[][], linkColumnIndexes: number[] = []) => {
  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <style>
      body { font-family: Segoe UI, Arial, sans-serif; }
      table { border-collapse: collapse; margin-bottom: 18px; }
      th, td { border: 1px solid #c9d2dc; padding: 6px 8px; vertical-align: top; }
      th { background: #e8eef5; font-weight: 600; }
      caption { text-align: left; font-size: 18px; font-weight: 700; margin-bottom: 12px; }
      h1 { margin: 0 0 18px; font-size: 22px; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(caption)}</h1>
    ${buildExcelTableHtml(caption, headers, rows, linkColumnIndexes)}
  </body>
</html>`;
};

interface CoordinateGridOptions {
  mapWidth: number;
  mapHeight: number;
  metersPerPixel: number;
  gridSquareMeters: number;
  zoom: number;
}

const drawCoordinateGrid = (
  ctx: CanvasRenderingContext2D,
  { mapWidth, mapHeight, metersPerPixel, gridSquareMeters, zoom }: CoordinateGridOptions,
) => {
  if (!Number.isFinite(metersPerPixel) || metersPerPixel <= 0) return;
  if (!Number.isFinite(gridSquareMeters) || gridSquareMeters <= 0) return;

  const squareSizePx = gridSquareMeters / metersPerPixel;
  if (!Number.isFinite(squareSizePx) || squareSizePx <= 0) return;

  const screenSquarePx = squareSizePx * zoom;
  const drawMinorSquares = screenSquarePx >= 14;
  let majorStep = 1;
  while (screenSquarePx * majorStep < 88) {
    majorStep *= 2;
  }

  ctx.save();
  ctx.lineWidth = 1 / zoom;

  if (drawMinorSquares) {
    ctx.strokeStyle = "rgba(226, 238, 255, 0.09)";
    for (let x = 0; x <= mapWidth; x += squareSizePx) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, mapHeight);
      ctx.stroke();
    }
    for (let y = 0; y <= mapHeight; y += squareSizePx) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(mapWidth, y);
      ctx.stroke();
    }
  }

  const majorStridePx = squareSizePx * majorStep;
  ctx.strokeStyle = "rgba(150, 194, 255, 0.24)";
  for (let x = 0; x <= mapWidth; x += majorStridePx) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, mapHeight);
    ctx.stroke();
  }
  for (let y = 0; y <= mapHeight; y += majorStridePx) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(mapWidth, y);
    ctx.stroke();
  }

  if (screenSquarePx * majorStep >= 70) {
    const labelPadding = 4 / zoom;
    const labelHeight = 15 / zoom;
    const minLabelScreenGap = 120;
    let labelEvery = 1;
    while (majorStridePx * zoom * labelEvery < minLabelScreenGap) {
      labelEvery *= 2;
    }
    const labelStridePx = majorStridePx * labelEvery;
    ctx.font = `${12 / zoom}px sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    const drawLabel = (label: string, drawX: number, drawY: number) => {
      const metrics = ctx.measureText(label);
      const labelWidth = metrics.width + labelPadding * 2;
      ctx.fillStyle = "rgba(8, 14, 20, 0.55)";
      ctx.fillRect(drawX, drawY, labelWidth, labelHeight);
      ctx.fillStyle = "rgba(233, 243, 255, 0.72)";
      ctx.fillText(label, drawX + labelPadding, drawY + 2 / zoom);
    };

    drawLabel("0m", 2 / zoom, 2 / zoom);

    for (let x = labelStridePx; x < mapWidth; x += labelStridePx) {
      drawLabel(`${Math.round(x * metersPerPixel)}m`, x + 2 / zoom, 2 / zoom);
    }

    for (let y = labelStridePx; y < mapHeight; y += labelStridePx) {
      drawLabel(`${Math.round(y * metersPerPixel)}m`, 2 / zoom, y + 2 / zoom);
    }
  }

  ctx.restore();
};

export default function App() {
  const [buildingLibrary, setBuildingLibrary] = useState<BuildingLibraryFile>(STARTER_LIBRARY);
  const [project, setProject] = useState<PlannerProject>(createEmptyProject);
  const [mapImage, setMapImage] = useState<LoadedImage | null>(null);
  const [layerImages, setLayerImages] = useState<Partial<Record<TerrainLayerKey, LoadedImage>>>({});
  const [viewport, setViewport] = useState<ViewportState>({ zoom: 1, offsetX: 80, offsetY: 80 });
  const [selectedBuildingId, setSelectedBuildingId] = useState(STARTER_LIBRARY.buildings[0]?.id ?? "");
  const [selectedObjectIds, setSelectedObjectIds] = useState<string[]>([]);
  const [mode, setMode] = useState<InteractionMode>("select");
  const [calibrationPoints, setCalibrationPoints] = useState<CalibrationPoint[]>([]);
  const [calibrationDistance, setCalibrationDistance] = useState("100");
  const [dragging, setDragging] = useState<DragState | null>(null);
  const [panning, setPanning] = useState<{ originX: number; originY: number; baseX: number; baseY: number } | null>(
    null,
  );
  const [selectionBox, setSelectionBox] = useState<SelectionBoxState | null>(null);
  const [message, setMessage] = useState("Load a map, calibrate the scale, and start laying out your settlement.");
  const [storageReady, setStorageReady] = useState(false);
  const [leftPanelOpen, setLeftPanelOpen] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [leftPanelPinned, setLeftPanelPinned] = useState(false);
  const [rightPanelPinned, setRightPanelPinned] = useState(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [showResourceSheet, setShowResourceSheet] = useState(false);
  const [buildingFilter, setBuildingFilter] = useState("");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const layerCanvasRefs = useRef<Partial<Record<TerrainLayerKey, HTMLCanvasElement>>>({});
  const pointerMovedRef = useRef(false);

  const selectedObjectIdSet = useMemo(() => new Set(selectedObjectIds), [selectedObjectIds]);
  const selectedObjects = useMemo(
    () => project.objects.filter((object) => selectedObjectIdSet.has(object.id)),
    [project.objects, selectedObjectIdSet],
  );
  const selectionCount = selectedObjects.length;
  const selectedObject = selectionCount === 1 ? selectedObjects[0] : null;
  const buildingDefinitionsById = useMemo(
    () => new Map(buildingLibrary.buildings.map((building) => [building.id, building])),
    [buildingLibrary.buildings],
  );
  const selectedObjectBuilding = selectedObject ? buildingDefinitionsById.get(selectedObject.type) ?? null : null;
  const selectedBuilding =
    buildingLibrary.buildings.find((item) => item.id === selectedBuildingId) ?? buildingLibrary.buildings[0];
  const buildingCostEntriesById = useMemo(
    () => new Map(BUILDING_COST_LIBRARY.entries.map((entry) => [entry.buildingId, entry])),
    [],
  );
  const buildingCostEntriesByName = useMemo(
    () => new Map(BUILDING_COST_LIBRARY.entries.map((entry) => [normalizeNameKey(entry.buildingName), entry])),
    [],
  );
  const buildingCapacityEntriesById = useMemo(
    () => new Map(BUILDING_CAPACITY_LIBRARY.entries.map((entry) => [entry.buildingId, entry])),
    [],
  );
  const buildingCapacityEntriesByName = useMemo(
    () => new Map(BUILDING_CAPACITY_LIBRARY.entries.map((entry) => [normalizeNameKey(entry.buildingName), entry])),
    [],
  );
  const materialTierEntriesByName = useMemo(
    () => new Map(MATERIAL_TIER_LIBRARY.entries.map((entry) => [normalizeNameKey(entry.material), entry])),
    [],
  );
  const currentBuildingCostRows = useMemo(
    () =>
      buildingLibrary.buildings.map((building) => ({
        building,
        costEntry:
          buildingCostEntriesById.get(building.id) ??
          buildingCostEntriesByName.get(normalizeNameKey(building.name)) ??
          null,
      })),
    [buildingCostEntriesById, buildingCostEntriesByName, buildingLibrary.buildings],
  );
  const currentBuildingCapacityRows = useMemo(
    () =>
      buildingLibrary.buildings.map((building) => ({
        building,
        capacityEntry:
          buildingCapacityEntriesById.get(building.id) ??
          buildingCapacityEntriesByName.get(normalizeNameKey(building.name)) ??
          null,
      })),
    [buildingCapacityEntriesById, buildingCapacityEntriesByName, buildingLibrary.buildings],
  );
  const buildCostSummary = useMemo(
    () =>
      currentBuildingCostRows.reduce(
        (summary, row) => {
          const status = row.costEntry?.status ?? "unknown";
          summary[status] += 1;
          return summary;
        },
        { sourced: 0, partial: 0, "no-cost": 0, unknown: 0 },
      ),
    [currentBuildingCostRows],
  );
  const buildCostMaterials = useMemo(() => {
    const materialSet = new Set<string>();
    currentBuildingCostRows.forEach((row) => {
      row.costEntry?.materials.forEach((material) => {
        materialSet.add(material.material);
      });
    });
    const priority = ["Construction Points", "Renown"];
    return Array.from(materialSet).sort((left, right) => {
      const leftPriority = priority.indexOf(left);
      const rightPriority = priority.indexOf(right);
      if (leftPriority !== -1 || rightPriority !== -1) {
        if (leftPriority === -1) return 1;
        if (rightPriority === -1) return -1;
        return leftPriority - rightPriority;
      }
      return left.localeCompare(right);
    });
  }, [currentBuildingCostRows]);
  const currentBuildingCostRowsById = useMemo(
    () => new Map(currentBuildingCostRows.map((row) => [row.building.id, row])),
    [currentBuildingCostRows],
  );
  const currentBuildingCapacityRowsById = useMemo(
    () => new Map(currentBuildingCapacityRows.map((row) => [row.building.id, row])),
    [currentBuildingCapacityRows],
  );
  const layoutBuildingRows = useMemo(() => {
    const grouped = new Map<
      string,
      {
        building: BuildingDefinition;
        costEntry: BuildingCostEntry | null;
        capacityEntry: BuildingCapacityEntry | null;
        count: number;
      }
    >();

    project.objects.forEach((object) => {
      const building = buildingDefinitionsById.get(object.type);
      if (!building) return;

      const existing = grouped.get(building.id);
      if (existing) {
        existing.count += 1;
        return;
      }

      grouped.set(building.id, {
        building,
        costEntry: currentBuildingCostRowsById.get(building.id)?.costEntry ?? null,
        capacityEntry: currentBuildingCapacityRowsById.get(building.id)?.capacityEntry ?? null,
        count: 1,
      });
    });

    return Array.from(grouped.values()).sort((left, right) => left.building.name.localeCompare(right.building.name));
  }, [buildingDefinitionsById, currentBuildingCapacityRowsById, currentBuildingCostRowsById, project.objects]);
  const layoutMaterialTotals = useMemo(() => {
    const totals = new Map<string, number>();
    layoutBuildingRows.forEach(({ count, costEntry }) => {
      costEntry?.materials.forEach((material) => {
        totals.set(material.material, (totals.get(material.material) ?? 0) + material.amount * count);
      });
    });
    return totals;
  }, [layoutBuildingRows]);
  const layoutPopulationWorkerSummary = useMemo(() => {
    let populationTotal = 0;
    let workerTotal = 0;
    let unknownPopulationBuildings = 0;
    let unknownWorkerBuildings = 0;

    layoutBuildingRows.forEach(({ count, building, capacityEntry }) => {
      if (capacityEntry?.housingSlots !== null && capacityEntry?.housingSlots !== undefined) {
        populationTotal += capacityEntry.housingSlots * count;
      } else if (building.tags.includes("housing")) {
        unknownPopulationBuildings += count;
      }

      if (capacityEntry?.workers !== null && capacityEntry?.workers !== undefined) {
        workerTotal += capacityEntry.workers * count;
      } else if (
        building.tags.some((tag) =>
          ["crafting", "cooking", "harvesting", "animal", "farming", "research", "service"].includes(tag),
        )
      ) {
        unknownWorkerBuildings += count;
      }
    });

    return {
      populationTotal,
      workerTotal,
      unknownPopulationBuildings,
      unknownWorkerBuildings,
    };
  }, [layoutBuildingRows]);
  const layoutMaterialRows = useMemo(
    () =>
      buildCostMaterials
        .filter((material) => (layoutMaterialTotals.get(material) ?? 0) > 0)
        .map((material) => {
          const tierEntry = materialTierEntriesByName.get(normalizeNameKey(material)) ?? null;
          return {
            material,
            amount: layoutMaterialTotals.get(material) ?? 0,
            tier: tierEntry?.tier ?? "unknown",
            notes: tierEntry?.notes ?? "",
          };
        }),
    [buildCostMaterials, layoutMaterialTotals, materialTierEntriesByName],
  );
  const layoutTierBuckets = useMemo(() => {
    const buckets = new Map<MaterialTierStatus, { material: string; amount: number; notes: string }[]>();
    MATERIAL_TIER_ORDER.forEach((tier) => buckets.set(tier, []));
    layoutMaterialRows.forEach((row) => {
      buckets.get(row.tier)?.push({ material: row.material, amount: row.amount, notes: row.notes });
    });
    return buckets;
  }, [layoutMaterialRows]);
  const layoutTierSummary = useMemo(
    () =>
      MATERIAL_TIER_ORDER.map((tier) => {
        const rows = layoutTierBuckets.get(tier) ?? [];
        return {
          tier,
          label: formatMaterialTier(tier),
          resourceTypes: rows.length,
          totalAmount: rows.reduce((sum, row) => sum + row.amount, 0),
        };
      }),
    [layoutTierBuckets],
  );
  const selectedObjectCostEntry = selectedObjectBuilding
    ? currentBuildingCostRowsById.get(selectedObjectBuilding.id)?.costEntry ?? null
    : null;
  const selectedObjectCostStatus = selectedObjectCostEntry?.status ?? null;
  const selectedObjectCapacityEntry = selectedObjectBuilding
    ? currentBuildingCapacityRowsById.get(selectedObjectBuilding.id)?.capacityEntry ?? null
    : null;
  const scaleBar = useMemo(
    () => getScaleBar(project.map.metersPerPixel, viewport.zoom),
    [project.map.metersPerPixel, viewport.zoom],
  );
  const visibleBuildings = useMemo(() => {
    const query = buildingFilter.trim().toLowerCase();
    if (!query) return buildingLibrary.buildings;
    return buildingLibrary.buildings.filter((building) => {
      const status = currentBuildingCostRowsById.get(building.id)?.costEntry?.status ?? "unknown";
      const haystack = `${building.name} ${building.tags.join(" ")} ${formatBuildCostStatus(status)}`.toLowerCase();
      return haystack.includes(query);
    });
  }, [buildingFilter, buildingLibrary.buildings, currentBuildingCostRowsById]);
  const activeStatusBuilding = selectedObjectBuilding ?? selectedBuilding;
  const activeStatusBuildingCostStatus =
    selectedObjectBuilding && selectedObjectCostStatus ? selectedObjectCostStatus : currentBuildingCostRowsById.get(selectedBuilding.id)?.costEntry?.status ?? "unknown";
  const mapWidth = project.map.source?.width ?? 1600;
  const mapHeight = project.map.source?.height ?? 900;

  const fitMapToViewport = (sourceWidth = mapWidth, sourceHeight = mapHeight) => {
    const canvas = canvasRef.current;
    if (!canvas || !sourceWidth || !sourceHeight) {
      setViewport({ zoom: 0.42, offsetX: 24, offsetY: 24 });
      return;
    }

    const padding = 48;
    const availableWidth = Math.max(200, canvas.clientWidth - padding * 2);
    const availableHeight = Math.max(200, canvas.clientHeight - padding * 2);
    const zoom = clamp(Math.min(availableWidth / sourceWidth, availableHeight / sourceHeight), 0.05, 6);
    const scaledWidth = sourceWidth * zoom;
    const scaledHeight = sourceHeight * zoom;

    setViewport({
      zoom,
      offsetX: (canvas.clientWidth - scaledWidth) / 2,
      offsetY: (canvas.clientHeight - scaledHeight) / 2,
    });
  };

  const dismissUnpinnedPanels = () => {
    if (focusMode) return;
    if (!leftPanelPinned) setLeftPanelOpen(false);
    if (!rightPanelPinned) setRightPanelOpen(false);
  };

  const setSingleSelection = (id: string | null) => {
    setSelectedObjectIds(id ? [id] : []);
  };

  const updateUiScale = (nextScale: number) => {
    setProject((current) => ({
      ...current,
      settings: {
        ...current.settings,
        uiScale: clamp(Number.isFinite(nextScale) ? nextScale : 1, 0.75, 1.75),
      },
    }));
  };

  const focusInspector = () => {
    if (focusMode) setFocusMode(false);
    setRightPanelOpen(true);
  };

  const toggleFocusMode = () => {
    setFocusMode((current) => {
      const next = !current;
      if (next) {
        setLeftPanelOpen(false);
        setRightPanelOpen(false);
      }
      return next;
    });
  };

  useEffect(() => {
    const loadInitialProject = async () => {
      try {
        const stored = await loadStoredProject();
        if (stored) {
          setProject(normalizeProject(stored));
          setMessage("Loaded saved planner data from your computer.");
          setStorageReady(true);
          return;
        }
      } catch {
        setMessage("Saved planner data could not be loaded. Starting with a blank project.");
      }

      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy) {
        try {
          const parsed = normalizeProject(JSON.parse(legacy) as PlannerProject);
          setProject(parsed);
          await saveStoredProject(parsed);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
          setMessage("Migrated older planner data into the new storage format.");
        } catch {
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      }

      setStorageReady(true);
    };

    void loadInitialProject();
  }, []);

  useEffect(() => {
    if (!storageReady) return;

    const persist = async () => {
      try {
        await saveStoredProject(project);
      } catch {
        setMessage("Planner data could not be saved locally. Export JSON if you need a backup.");
      }
    };

    void persist();
  }, [project, storageReady]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        if (!isEditableTarget(event.target)) {
          event.preventDefault();
          setSpacePressed(true);
        }
        return;
      }

      if (isEditableTarget(event.target)) return;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveStoredProject(project)
          .then(() => setMessage("Saved this layout to your computer."))
          .catch(() => setMessage("Saving failed. Export JSON if you need a backup."));
        return;
      }

      switch (event.key.toLowerCase()) {
        case "b":
          setMode("place");
          setMessage(`Blueprint placement ready for ${selectedBuilding.name}.`);
          break;
        case "v":
          setMode("select");
          setMessage("Selection and movement mode active.");
          break;
        case "c":
          setMode("calibrate");
          setMessage("Calibration mode active. Click two points on the map.");
          break;
        case "r":
          if (selectedObject) {
            updateSelectedObject({ rotation: (selectedObject.rotation + 90) % 360 });
          }
          break;
        case "d":
          if (selectionCount) duplicateSelected();
          break;
        case "g":
          setProject((current) => ({
            ...current,
            settings: {
              ...current.settings,
              showCoordinateGrid: !current.settings.showCoordinateGrid,
            },
          }));
          break;
        case "f":
          fitMapToViewport();
          break;
        case "h":
          toggleFocusMode();
          break;
        case "=":
        case "+":
          setViewport((current) => ({ ...current, zoom: clamp(current.zoom * 1.15, 0.1, 6) }));
          break;
        case "-":
        case "_":
          setViewport((current) => ({ ...current, zoom: clamp(current.zoom / 1.15, 0.1, 6) }));
          break;
        case "escape":
          setMode("select");
          break;
        default:
          break;
      }

      if (event.key === "Delete" || event.key === "Backspace") {
        if (selectionCount) {
          event.preventDefault();
          deleteSelected();
        }
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        setSpacePressed(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [project, selectedBuilding.name, selectedObject, selectionCount]);

  useEffect(() => {
    const loadAssets = async () => {
      if (project.map.source) {
        setMapImage(await loadImageAsset(project.map.source));
      } else {
        setMapImage(null);
      }
    };
    void loadAssets();
  }, [project.map.source]);

  useEffect(() => {
    const loadLayers = async () => {
      const entries = await Promise.all(
        (Object.keys(project.layers) as TerrainLayerKey[]).map(async (key) => {
          const layer = project.layers[key];
          if (!layer.asset) return [key, null] as const;
          return [key, await loadImageAsset(layer.asset)] as const;
        }),
      );
      setLayerImages(
        Object.fromEntries(entries.filter((entry): entry is [TerrainLayerKey, LoadedImage] => Boolean(entry[1]))),
      );
    };
    void loadLayers();
  }, [project.layers]);

  useEffect(() => {
    const canvases: Partial<Record<TerrainLayerKey, HTMLCanvasElement>> = {};
    (Object.keys(layerImages) as TerrainLayerKey[]).forEach((key) => {
      const loaded = layerImages[key];
      if (!loaded) return;
      const canvas = document.createElement("canvas");
      canvas.width = loaded.asset.width;
      canvas.height = loaded.asset.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(loaded.image, 0, 0);
      canvases[key] = canvas;
    });
    layerCanvasRefs.current = canvases;
  }, [layerImages]);

  const validateObject = useMemo(
    () => (object: PlacedObject, objects: PlacedObject[]) => {
      const notes: string[] = [];
      let status: ValidationState = "valid";
      const polygon = getObjectCorners(object, project.map.metersPerPixel);
      const tolerancePx = project.settings.toleranceMeters / project.map.metersPerPixel;
      const toleranceRatio = Math.min(0.3, tolerancePx / Math.max(1, object.widthMeters / project.map.metersPerPixel));

      (Object.keys(project.layers) as TerrainLayerKey[]).forEach((key) => {
        const layer = project.layers[key];
        const canvas = layerCanvasRefs.current[key];
        if (!canvas || !layer.asset) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const coverage = sampleCoverage(ctx, canvas.width, canvas.height, polygon);
        if (layer.mode === "allow" && coverage < 1 - toleranceRatio) {
          status = getStatusPriority(status) >= getStatusPriority("warning") ? status : "warning";
          notes.push(`${LAYER_META[key].label}: outside buildable area by ${Math.round((1 - coverage) * 100)}%.`);
        }
        if (layer.mode === "forbid" && coverage > toleranceRatio) {
          status = "invalid";
          notes.push(`${LAYER_META[key].label}: overlaps forbidden terrain by ${Math.round(coverage * 100)}%.`);
        }
        if (layer.mode === "warn" && coverage > toleranceRatio) {
          status = status === "invalid" ? status : "warning";
          notes.push(`${LAYER_META[key].label}: overlaps caution terrain by ${Math.round(coverage * 100)}%.`);
        }
      });

      objects.forEach((other) => {
        if (other.id === object.id) return;
        if (rectsOverlap(object, other, project.map.metersPerPixel, project.settings.spacingBufferMeters)) {
          status = "invalid";
          notes.push(`Conflicts with ${other.type} footprint or spacing buffer.`);
        }
      });

      if (notes.length === 0) {
        notes.push("Placement looks clear under the current scale and terrain assumptions.");
      }

      return { ...object, validation: status, notes };
    },
    [project.layers, project.map.metersPerPixel, project.settings.spacingBufferMeters, project.settings.toleranceMeters],
  );

  const updateObjectsWithValidation = (objects: PlacedObject[]) => objects.map((object) => validateObject(object, objects));

  useEffect(() => {
    setProject((current) => ({ ...current, objects: updateObjectsWithValidation(current.objects) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validateObject]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = "#182028";
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.translate(viewport.offsetX, viewport.offsetY);
    ctx.scale(viewport.zoom, viewport.zoom);

    if (mapImage) {
      ctx.drawImage(mapImage.image, 0, 0);
    } else {
      ctx.fillStyle = "#24313d";
      ctx.fillRect(0, 0, mapWidth, mapHeight);
      ctx.strokeStyle = "#3a4b5a";
      for (let x = 0; x < mapWidth; x += 100) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, mapHeight);
        ctx.stroke();
      }
      for (let y = 0; y < mapHeight; y += 100) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(mapWidth, y);
        ctx.stroke();
      }
    }

    (Object.keys(project.layers) as TerrainLayerKey[]).forEach((key) => {
      const layer = project.layers[key];
      const loaded = layerImages[key];
      if (!layer.visible || !loaded) return;
      ctx.save();
      ctx.globalAlpha = layer.opacity;
      ctx.drawImage(loaded.image, 0, 0);
      ctx.restore();
    });

    if (project.settings.showCoordinateGrid) {
      drawCoordinateGrid(ctx, {
        mapWidth,
        mapHeight,
        metersPerPixel: project.map.metersPerPixel,
        gridSquareMeters: project.settings.gridSquareMeters,
        zoom: viewport.zoom,
      });
    }

    project.objects.forEach((object) => {
      const polygon = getObjectCorners(object, project.map.metersPerPixel);
      ctx.save();
      ctx.fillStyle =
        object.validation === "invalid"
          ? "rgba(255, 107, 107, 0.45)"
          : object.validation === "warning"
            ? "rgba(255, 200, 87, 0.4)"
            : "rgba(79, 193, 122, 0.4)";
      ctx.strokeStyle = selectedObjectIdSet.has(object.id) ? "#ffffff" : "#10161d";
      ctx.lineWidth = selectedObjectIdSet.has(object.id) ? 3 / viewport.zoom : 2 / viewport.zoom;
      ctx.beginPath();
      polygon.forEach((corner, index) => {
        if (index === 0) ctx.moveTo(corner.x, corner.y);
        else ctx.lineTo(corner.x, corner.y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#f3f6fb";
      ctx.font = `${12 / viewport.zoom}px sans-serif`;
      ctx.fillText(object.type, object.x - 18 / viewport.zoom, object.y);
      ctx.restore();
    });

    if (mode === "calibrate") {
      calibrationPoints.forEach((point, index) => {
        ctx.fillStyle = index === 0 ? "#74c0fc" : "#ffd43b";
        ctx.beginPath();
        ctx.arc(point.x, point.y, 6 / viewport.zoom, 0, Math.PI * 2);
        ctx.fill();
      });
      if (calibrationPoints.length === 2) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2 / viewport.zoom;
        ctx.beginPath();
        ctx.moveTo(calibrationPoints[0].x, calibrationPoints[0].y);
        ctx.lineTo(calibrationPoints[1].x, calibrationPoints[1].y);
        ctx.stroke();
      }
    }

    if (selectionBox) {
      const bounds = getAxisAlignedBounds([selectionBox.start, selectionBox.current]);
      ctx.save();
      ctx.fillStyle = "rgba(102, 176, 255, 0.12)";
      ctx.strokeStyle = "rgba(147, 205, 255, 0.95)";
      ctx.setLineDash([8 / viewport.zoom, 6 / viewport.zoom]);
      ctx.lineWidth = 2 / viewport.zoom;
      ctx.fillRect(bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
      ctx.strokeRect(bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
      ctx.restore();
    }

    ctx.restore();
  }, [
    calibrationPoints,
    layerImages,
    mapHeight,
    mapImage,
    mapWidth,
    mode,
    project.layers,
    project.map.metersPerPixel,
    project.objects,
    project.settings.gridSquareMeters,
    project.settings.showCoordinateGrid,
    selectedObjectIdSet,
    selectionBox,
    viewport.offsetX,
    viewport.offsetY,
    viewport.zoom,
  ]);

  const screenToMap = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - viewport.offsetX) / viewport.zoom,
      y: (clientY - rect.top - viewport.offsetY) / viewport.zoom,
    };
  };

  const hitTestObject = (point: { x: number; y: number }) =>
    [...project.objects]
      .reverse()
      .find((object) => pointInPolygon(point, getObjectCorners(object, project.map.metersPerPixel))) ?? null;

  const finalizeSelectionBox = (box: SelectionBoxState) => {
    const bounds = getAxisAlignedBounds([box.start, box.current]);
    const matchedIds = project.objects
      .filter((object) =>
        boundsIntersect(getAxisAlignedBounds(getObjectCorners(object, project.map.metersPerPixel)), bounds),
      )
      .map((object) => object.id);

    setSelectedObjectIds((current) => {
      if (!box.append) return matchedIds;
      return Array.from(new Set([...current, ...matchedIds]));
    });

    if (matchedIds.length > 0) {
      focusInspector();
      setMessage(
        box.append
          ? `Added ${matchedIds.length} blueprint${matchedIds.length === 1 ? "" : "s"} to the selection.`
          : `Selected ${matchedIds.length} blueprint${matchedIds.length === 1 ? "" : "s"}.`,
      );
    } else if (!box.append) {
      setMessage("Selection cleared.");
    }
  };

  const placeObject = (point: { x: number; y: number }) => {
    const placed: PlacedObject = {
      id: uid(),
      type: selectedBuilding.name,
      x: point.x,
      y: point.y,
      rotation: 0,
      widthMeters: selectedBuilding.widthMeters,
      heightMeters: selectedBuilding.heightMeters,
      validation: "valid",
      notes: [],
    };
    setProject((current) => ({ ...current, objects: updateObjectsWithValidation([...current.objects, placed]) }));
    setSelectedObjectIds([placed.id]);
    setMessage(`Placed ${selectedBuilding.name} blueprint.`);
  };

  const handleCanvasClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (pointerMovedRef.current) {
      pointerMovedRef.current = false;
      return;
    }

    const point = screenToMap(event.clientX, event.clientY);
    const hit = hitTestObject(point);

    if (mode === "place") {
      if (hit) {
        if (event.shiftKey) {
          setSelectedObjectIds((current) =>
            current.includes(hit.id) ? current.filter((id) => id !== hit.id) : [...current, hit.id],
          );
          setMessage(`Toggled ${hit.type} in the selection.`);
        } else {
          setSingleSelection(hit.id);
          setMessage(`Selected ${hit.type}.`);
        }
        focusInspector();
        return;
      }
      placeObject(point);
      return;
    }
    if (mode === "calibrate") {
      setCalibrationPoints((current) => (current.length === 2 ? [point] : [...current, point]));
      return;
    }

    if (hit) {
      if (event.shiftKey) {
        setSelectedObjectIds((current) =>
          current.includes(hit.id) ? current.filter((id) => id !== hit.id) : [...current, hit.id],
        );
        setMessage(`Toggled ${hit.type} in the selection.`);
      } else {
        setSingleSelection(hit.id);
        setMessage(`Selected ${hit.type}.`);
      }
      focusInspector();
      return;
    }

    if (!event.shiftKey) {
      setSelectedObjectIds([]);
      setMessage("Selection cleared.");
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    pointerMovedRef.current = false;
    dismissUnpinnedPanels();

    const point = screenToMap(event.clientX, event.clientY);
    const hit = hitTestObject(point);

    if (spacePressed || event.button === 1) {
      setPanning({ originX: event.clientX, originY: event.clientY, baseX: viewport.offsetX, baseY: viewport.offsetY });
      return;
    }

    if (mode !== "calibrate" && hit && event.button === 0) {
      if (event.shiftKey) return;

      const dragIds = selectedObjectIdSet.has(hit.id) ? selectedObjectIds : [hit.id];
      const origins = Object.fromEntries(
        project.objects
          .filter((object) => dragIds.includes(object.id))
          .map((object) => [object.id, { x: object.x, y: object.y }]),
      );

      if (!selectedObjectIdSet.has(hit.id)) {
        setSelectedObjectIds([hit.id]);
      }
      focusInspector();
      setDragging({ ids: dragIds, anchor: point, origins });
      return;
    }

    if (mode === "select" && event.button === 0) {
      setSelectionBox({ start: point, current: point, append: event.shiftKey });
      return;
    }

    setPanning({ originX: event.clientX, originY: event.clientY, baseX: viewport.offsetX, baseY: viewport.offsetY });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const movement = Math.abs(event.movementX) + Math.abs(event.movementY);
    if (movement > 0) {
      pointerMovedRef.current = true;
    }

    if (selectionBox) {
      const point = screenToMap(event.clientX, event.clientY);
      setSelectionBox((current) => (current ? { ...current, current: point } : current));
      return;
    }

    if (dragging) {
      const point = screenToMap(event.clientX, event.clientY);
      const deltaX = point.x - dragging.anchor.x;
      const deltaY = point.y - dragging.anchor.y;
      setProject((current) => ({
        ...current,
        objects: updateObjectsWithValidation(
          current.objects.map((object) =>
            dragging.ids.includes(object.id)
              ? {
                  ...object,
                  x: dragging.origins[object.id].x + deltaX,
                  y: dragging.origins[object.id].y + deltaY,
                }
              : object,
          ),
        ),
      }));
      return;
    }
    if (panning) {
      setViewport((current) => ({
        ...current,
        offsetX: panning.baseX + (event.clientX - panning.originX),
        offsetY: panning.baseY + (event.clientY - panning.originY),
      }));
    }
  };

  const stopInteractions = () => {
    if (selectionBox) {
      finalizeSelectionBox(selectionBox);
    }
    setDragging(null);
    setPanning(null);
    setSelectionBox(null);
  };

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;

    const rect = canvas.getBoundingClientRect();
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;

    setViewport((current) => {
      const nextZoom = clamp(current.zoom * (event.deltaY < 0 ? 1.12 : 0.88), 0.05, 6);
      const zoomRatio = nextZoom / current.zoom;

      return {
        zoom: nextZoom,
        offsetX: pointerX - (pointerX - current.offsetX) * zoomRatio,
        offsetY: pointerY - (pointerY - current.offsetY) * zoomRatio,
      };
    });
  };

  const handleMapAsset = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const asset = await readFileAsAsset(file);
    setProject((current) => ({ ...current, map: { ...current.map, source: asset } }));
    requestAnimationFrame(() => fitMapToViewport(asset.width, asset.height));
    setMessage(`Loaded map ${file.name}.`);
  };

  const handleLayerAsset = async (key: TerrainLayerKey, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const asset = await readFileAsAsset(file);
    setProject((current) => ({
      ...current,
      layers: { ...current.layers, [key]: { ...current.layers[key], asset } },
    }));
    setMessage(`Loaded ${LAYER_META[key].label.toLowerCase()} layer.`);
  };

  const commitCalibration = () => {
    if (calibrationPoints.length !== 2) {
      setMessage("Pick exactly two points on the map first.");
      return;
    }
    const realDistance = Number(calibrationDistance);
    if (!Number.isFinite(realDistance) || realDistance <= 0) {
      setMessage("Enter a real-world distance in meters.");
      return;
    }
    const pixelDistance = distance(calibrationPoints[0], calibrationPoints[1]);
    if (pixelDistance === 0) {
      setMessage("Calibration points must be different.");
      return;
    }
    const metersPerPixel = realDistance / pixelDistance;
    setProject((current) => ({
      ...current,
      map: { ...current.map, metersPerPixel },
      objects: updateObjectsWithValidation(current.objects),
    }));
    setMessage(`Scale calibrated to ${metersPerPixel.toFixed(4)} meters per pixel.`);
  };

  const updateSelectedObject = (patch: Partial<PlacedObject>) => {
    if (!selectedObject) return;
    setProject((current) => ({
      ...current,
      objects: updateObjectsWithValidation(
        current.objects.map((object) => (object.id === selectedObject.id ? { ...object, ...patch } : object)),
      ),
    }));
  };

  const duplicateSelected = () => {
    if (!selectedObjects.length) return;

    const copies = selectedObjects.map((object) => ({
      ...object,
      id: uid(),
      x: object.x + 20,
      y: object.y + 20,
    }));

    setProject((current) => ({ ...current, objects: updateObjectsWithValidation([...current.objects, ...copies]) }));
    setSelectedObjectIds(copies.map((object) => object.id));
    setMessage(`Duplicated ${copies.length} blueprint${copies.length === 1 ? "" : "s"}.`);
  };

  const deleteSelected = () => {
    if (!selectedObjectIds.length) return;
    const idsToDelete = new Set(selectedObjectIds);
    setProject((current) => ({
      ...current,
      objects: updateObjectsWithValidation(current.objects.filter((object) => !idsToDelete.has(object.id))),
    }));
    setSelectedObjectIds([]);
    setMessage(`Deleted ${idsToDelete.size} blueprint${idsToDelete.size === 1 ? "" : "s"}.`);
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
    downloadBlob(blob, "bellwright-plan.json");
  };

  const importJson = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setProject(normalizeProject(JSON.parse(text) as PlannerProject));
    setSelectedObjectIds([]);
    setCalibrationPoints([]);
    setMessage(`Loaded project ${file.name}.`);
  };

  const exportBuildingLibrary = () => {
    const blob = new Blob([JSON.stringify(buildingLibrary, null, 2)], { type: "application/json" });
    downloadBlob(blob, "bellwright-buildings.json");
  };

  const exportBuildCostsExcel = () => {
    const headers = [
      "Building",
      "Blueprint ID",
      "Tags",
      "Footprint (m)",
      "Workers",
      "Housing Slots",
      "Cost Status",
      "Notes",
      "Source URL",
      ...buildCostMaterials,
    ];

    const bodyRows = currentBuildingCostRows
      .map(({ building, costEntry }) => {
        const capacityEntry = currentBuildingCapacityRowsById.get(building.id)?.capacityEntry ?? null;
        const materialAmounts = new Map(costEntry?.materials.map((material) => [material.material, material.amount]) ?? []);
        const notes = costEntry?.notes ?? (!costEntry ? "No matching build-cost entry was available for this building." : "");
        return [
          building.name,
          building.id,
          building.tags.join(", "),
          `${building.widthMeters} x ${building.heightMeters}`,
          capacityEntry?.workers === null || capacityEntry?.workers === undefined ? "Unknown" : String(capacityEntry.workers),
          capacityEntry?.housingSlots === null || capacityEntry?.housingSlots === undefined
            ? "Unknown"
            : String(capacityEntry.housingSlots),
          formatBuildCostStatus(costEntry?.status ?? "unknown"),
          notes,
          costEntry?.sourceUrl ?? "",
          ...buildCostMaterials.map((material) => (materialAmounts.has(material) ? String(materialAmounts.get(material)) : "")),
        ];
      });

    const workbookHtml = buildExcelWorkbookHtml(
      `Bellwright Building Costs (${BUILDING_COST_LIBRARY.retrievedAt})`,
      headers,
      bodyRows,
      [6],
    );

    const blob = new Blob([`\ufeff${workbookHtml}`], { type: "application/vnd.ms-excel;charset=utf-8" });
    downloadBlob(blob, `bellwright-building-costs-${BUILDING_COST_LIBRARY.retrievedAt}.xls`);
    setMessage("Exported the building-cost spreadsheet for the current roster.");
  };

  const exportSelectedBuildCostExcel = () => {
    if (!selectedObject || !selectedObjectBuilding) return;

    const costEntry = selectedObjectCostEntry;
    const summaryTable = buildExcelTableHtml(
      "Selected Blueprint",
      [
        "Building",
        "Placed Blueprint ID",
        "Blueprint Type ID",
        "Footprint (m)",
        "Rotation",
        "Workers",
        "Housing Slots",
        "Cost Status",
        "Notes",
        "Source URL",
      ],
      [
        [
          selectedObjectBuilding.name,
          selectedObject.id,
          selectedObjectBuilding.id,
          `${selectedObject.widthMeters} x ${selectedObject.heightMeters}`,
          `${selectedObject.rotation}`,
          selectedObjectCapacityEntry?.workers === null || selectedObjectCapacityEntry?.workers === undefined
            ? "Unknown"
            : String(selectedObjectCapacityEntry.workers),
          selectedObjectCapacityEntry?.housingSlots === null || selectedObjectCapacityEntry?.housingSlots === undefined
            ? "Unknown"
            : String(selectedObjectCapacityEntry.housingSlots),
          formatBuildCostStatus(costEntry?.status ?? "unknown"),
          costEntry?.notes ?? (!costEntry ? "No matching build-cost entry was available for this building." : ""),
          costEntry?.sourceUrl ?? "",
        ],
      ],
      [9],
    );
    const materialRows =
      costEntry?.materials.map((material) => {
        const tierEntry = materialTierEntriesByName.get(normalizeNameKey(material.material)) ?? null;
        return [
          material.material,
          formatMaterialTier(tierEntry?.tier ?? "unknown"),
          String(material.amount),
          tierEntry?.notes ?? "",
        ];
      }) ?? [];
    const materialsTable = buildExcelTableHtml(
      "Resource Cost Breakdown",
      ["Material", "Tier", "Amount", "Tier Notes"],
      materialRows.length ? materialRows : [["No sourced materials available for this building.", "", "", ""]],
    );
    const workbookHtml = `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <style>
      body { font-family: Segoe UI, Arial, sans-serif; }
      table { border-collapse: collapse; margin-bottom: 18px; }
      th, td { border: 1px solid #c9d2dc; padding: 6px 8px; vertical-align: top; }
      th { background: #e8eef5; font-weight: 600; }
      caption { text-align: left; font-size: 18px; font-weight: 700; margin-bottom: 12px; }
      h1 { margin: 0 0 18px; font-size: 22px; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(`${selectedObjectBuilding.name} Resource Cost (${BUILDING_COST_LIBRARY.retrievedAt})`)}</h1>
    ${summaryTable}
    ${materialsTable}
  </body>
</html>`;

    const filePart = slugifyFilePart(selectedObjectBuilding.name) || "building";
    const blob = new Blob([`\ufeff${workbookHtml}`], { type: "application/vnd.ms-excel;charset=utf-8" });
    downloadBlob(blob, `bellwright-resource-cost-${filePart}.xls`);
    setMessage(`Exported the resource-cost spreadsheet for ${selectedObjectBuilding.name}.`);
  };

  const exportLayoutBuildCostsExcel = () => {
    const buildingRows = layoutBuildingRows.map(({ building, count, costEntry, capacityEntry }) => [
      building.name,
      String(count),
      building.id,
      `${building.widthMeters} x ${building.heightMeters}`,
      capacityEntry?.workers === null || capacityEntry?.workers === undefined ? "Unknown" : String(capacityEntry.workers * count),
      capacityEntry?.housingSlots === null || capacityEntry?.housingSlots === undefined
        ? "Unknown"
        : String(capacityEntry.housingSlots * count),
      formatBuildCostStatus(costEntry?.status ?? "unknown"),
      costEntry?.notes ?? (!costEntry ? "No matching build-cost entry was available for this building." : ""),
      costEntry?.sourceUrl ?? "",
    ]);
    const totalRows = layoutMaterialRows.map((row) => [row.material, formatMaterialTier(row.tier), String(row.amount), row.notes]);
    const tierSummaryRows = layoutTierSummary
      .filter((tier) => tier.resourceTypes > 0)
      .map((tier) => [tier.label, String(tier.resourceTypes), String(tier.totalAmount)]);
    const workforceRows = [
      [
        "Population / Housing Slots",
        String(layoutPopulationWorkerSummary.populationTotal),
        String(layoutPopulationWorkerSummary.unknownPopulationBuildings),
      ],
      [
        "Worker Slots",
        String(layoutPopulationWorkerSummary.workerTotal),
        String(layoutPopulationWorkerSummary.unknownWorkerBuildings),
      ],
      [
        "Housing Balance",
        String(layoutPopulationWorkerSummary.populationTotal - layoutPopulationWorkerSummary.workerTotal),
        "0",
      ],
    ];

    const workbookHtml = `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <style>
      body { font-family: Segoe UI, Arial, sans-serif; }
      table { border-collapse: collapse; margin-bottom: 18px; }
      th, td { border: 1px solid #c9d2dc; padding: 6px 8px; vertical-align: top; }
      th { background: #e8eef5; font-weight: 600; }
      caption { text-align: left; font-size: 18px; font-weight: 700; margin-bottom: 12px; }
      h1 { margin: 0 0 18px; font-size: 22px; }
      p { margin: 0 0 16px; color: #334155; }
    </style>
  </head>
  <body>
    <h1>Bellwright Layout Resource Cost (${escapeHtml(BUILDING_COST_LIBRARY.retrievedAt)})</h1>
    <p>${escapeHtml(`${project.objects.length} placed blueprints across ${layoutBuildingRows.length} building types.`)}</p>
    ${buildExcelTableHtml(
      "Population And Workforce",
      ["Metric", "Known Total", "Buildings With Unknown Count"],
      workforceRows,
    )}
    ${buildExcelTableHtml(
      "Buildings On Current Map",
      ["Building", "Count On Map", "Blueprint ID", "Footprint (m)", "Workers", "Housing Slots", "Cost Status", "Notes", "Source URL"],
      buildingRows,
      [8],
    )}
    ${buildExcelTableHtml(
      "Tier Summary",
      ["Tier", "Resource Types", "Total Amount"],
      tierSummaryRows.length ? tierSummaryRows : [["No tiered resources on the current map yet.", "", ""]],
    )}
    ${buildExcelTableHtml(
      "Total Materials For Current Map",
      ["Material", "Tier", "Total Required", "Tier Notes"],
      totalRows.length ? totalRows : [["No sourced materials available for the current map selection.", "", "", ""]],
    )}
  </body>
</html>`;

    const blob = new Blob([`\ufeff${workbookHtml}`], { type: "application/vnd.ms-excel;charset=utf-8" });
    downloadBlob(blob, `bellwright-layout-costs-${BUILDING_COST_LIBRARY.retrievedAt}.xls`);
    setMessage("Exported the current map's building counts and total material costs.");
  };

  const importBuildingLibrary = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = JSON.parse(text) as BuildingLibraryFile;
    if (!parsed.buildings?.length) {
      setMessage("That building library file does not contain any buildings.");
      return;
    }
    setBuildingLibrary(parsed);
    setSelectedBuildingId(parsed.buildings[0].id);
    setMessage(`Loaded building library ${file.name}.`);
  };

  const exportPng = () => {
    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = mapWidth;
    exportCanvas.height = mapHeight;
    const ctx = exportCanvas.getContext("2d");
    if (!ctx) return;
    if (mapImage) ctx.drawImage(mapImage.image, 0, 0);
    else {
      ctx.fillStyle = "#24313d";
      ctx.fillRect(0, 0, mapWidth, mapHeight);
    }
    (Object.keys(project.layers) as TerrainLayerKey[]).forEach((key) => {
      const layer = project.layers[key];
      const loaded = layerImages[key];
      if (!layer.visible || !loaded) return;
      ctx.save();
      ctx.globalAlpha = layer.opacity;
      ctx.drawImage(loaded.image, 0, 0);
      ctx.restore();
    });
    if (project.settings.showCoordinateGrid) {
      drawCoordinateGrid(ctx, {
        mapWidth,
        mapHeight,
        metersPerPixel: project.map.metersPerPixel,
        gridSquareMeters: project.settings.gridSquareMeters,
        zoom: 1,
      });
    }
    project.objects.forEach((object) => {
      const polygon = getObjectCorners(object, project.map.metersPerPixel);
      ctx.fillStyle =
        object.validation === "invalid"
          ? "rgba(255, 107, 107, 0.45)"
          : object.validation === "warning"
            ? "rgba(255, 200, 87, 0.4)"
            : "rgba(79, 193, 122, 0.4)";
      ctx.strokeStyle = "#0d1117";
      ctx.beginPath();
      polygon.forEach((corner, index) => {
        if (index === 0) ctx.moveTo(corner.x, corner.y);
        else ctx.lineTo(corner.x, corner.y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    });
    exportCanvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, "bellwright-plan.png");
    });
  };

  const saveLocal = () => {
    void saveStoredProject(project)
      .then(() => setMessage("Saved this layout to your computer."))
      .catch(() => setMessage("Saving failed. Export JSON if you need a backup."));
  };

  const loadLocal = () => {
    void loadStoredProject()
      .then((stored) => {
        if (!stored) {
          setMessage("No saved local layout was found.");
          return;
        }
        setProject(stored);
        setSelectedObjectIds([]);
        setCalibrationPoints([]);
        setMessage("Loaded the saved local layout.");
      })
      .catch(() => setMessage("Saved local layout could not be loaded."));
  };

  const resetProject = () => {
    setProject(createEmptyProject());
    setSelectedObjectIds([]);
    setCalibrationPoints([]);
    requestAnimationFrame(() => fitMapToViewport(1600, 900));
    void clearStoredProject().catch(() => undefined);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    setMessage("Reset to a blank project.");
  };

  return (
    <div
      className={`app-shell ${focusMode ? "focus-mode" : ""}`}
      style={{ "--ui-scale": String(project.settings.uiScale) } as CSSProperties}
    >
      <main className="canvas-stage">
        <div className="canvas-shell">
          <canvas
            ref={canvasRef}
            className="planner-canvas"
            onClick={handleCanvasClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={stopInteractions}
            onPointerLeave={stopInteractions}
            onWheel={handleWheel}
          />

          <div className="map-hud map-hud-top-left">
            <div className="floating-card">
              <div className="floating-bar">
                <button
                  className={leftPanelOpen && !focusMode ? "active" : ""}
                  onClick={() => {
                    setFocusMode(false);
                    setLeftPanelOpen((current) => !current);
                  }}
                >
                  Tools
                </button>
                <button
                  className={rightPanelOpen && !focusMode ? "active" : ""}
                  onClick={() => {
                    setFocusMode(false);
                    setRightPanelOpen((current) => !current);
                  }}
                >
                  Inspector
                </button>
                <button className={focusMode ? "active" : ""} onClick={toggleFocusMode}>
                  Focus `H`
                </button>
                <button
                  className={project.settings.showCoordinateGrid ? "active" : ""}
                  onClick={() =>
                    setProject((current) => ({
                      ...current,
                      settings: {
                        ...current.settings,
                        showCoordinateGrid: !current.settings.showCoordinateGrid,
                      },
                    }))
                  }
                >
                  Grid `G`
                </button>
              </div>
              <div className="floating-bar">
                <button className={mode === "select" ? "active" : ""} onClick={() => setMode("select")}>
                  Move `V`
                </button>
                <button className={mode === "place" ? "active" : ""} onClick={() => setMode("place")}>
                  Blueprint `B`
                </button>
                <button className={mode === "calibrate" ? "active" : ""} onClick={() => setMode("calibrate")}>
                  Calibrate `C`
                </button>
              </div>
              <div className="floating-bar">
                <span className="floating-stat">UI {Math.round(project.settings.uiScale * 100)}%</span>
                <button onClick={() => updateUiScale(project.settings.uiScale - 0.1)}>UI -</button>
                <button onClick={() => updateUiScale(project.settings.uiScale + 0.1)}>UI +</button>
                <button onClick={() => updateUiScale(1)}>Reset UI</button>
              </div>
              <div className="floating-bar">
                <label className="floating-select">
                  <span>Blueprint</span>
                  <select
                    value={selectedBuildingId}
                    onChange={(event) => {
                      setSelectedBuildingId(event.target.value);
                      setMode("place");
                    }}
                  >
                    {buildingLibrary.buildings.map((building) => (
                      <option key={building.id} value={building.id}>
                        {building.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  disabled={!selectedObject}
                  onClick={() => selectedObject && updateSelectedObject({ rotation: (selectedObject.rotation + 90) % 360 })}
                >
                  Rotate `R`
                </button>
                <button disabled={!selectionCount} onClick={duplicateSelected}>
                  Duplicate `D`
                </button>
                <button className="danger" disabled={!selectionCount} onClick={deleteSelected}>
                  Delete
                </button>
              </div>
            </div>
          </div>

          <div className="map-hud map-hud-top-right">
            <div className="floating-card floating-bar">
              <button onClick={() => setViewport((current) => ({ ...current, zoom: clamp(current.zoom / 1.15, 0.1, 6) }))}>
                Zoom Out
              </button>
              <button onClick={() => setViewport((current) => ({ ...current, zoom: clamp(current.zoom * 1.15, 0.1, 6) }))}>
                Zoom In
              </button>
              <button onClick={() => fitMapToViewport()}>Fit `F`</button>
              <button onClick={saveLocal}>Save</button>
            </div>
          </div>

          <div className="map-hud map-hud-bottom-left">
            <div className="floating-bar">
              <button className="help-button" onClick={() => setShowShortcutHelp((current) => !current)}>
                {showShortcutHelp ? "Hide Help" : "Help"}
              </button>
              {showShortcutHelp ? (
                <div className="floating-card hint-card">
                  <strong>Shortcuts</strong>
                  <span>`B` place blueprint</span>
                  <span>`V` select and move</span>
                  <span>Drag empty space to box-select</span>
                  <span>`G` toggle coordinate grid</span>
                  <span>`Space` hold to pan</span>
                  <span>`Shift` add to selection</span>
                  <span>`R` rotate, `Delete` remove</span>
                </div>
              ) : null}
            </div>
          </div>

          <div className={`map-hud map-hud-bottom-right ${focusMode ? "hidden-hud" : ""}`}>
            <div className="status-stack">
              <div className="floating-card scale-card">
                <div className="scale-meta">
                  <span>Scale</span>
                  <strong>{scaleBar.label}</strong>
                </div>
                <div className="scale-bar" aria-label={`Scale bar showing ${scaleBar.label}`}>
                  <div className="scale-bar-line" style={{ width: `${scaleBar.pixels}px` }} />
                  <div className="scale-bar-ticks" style={{ width: `${scaleBar.pixels}px` }}>
                    <span>0</span>
                    <span>{scaleBar.label}</span>
                  </div>
                </div>
              </div>
              <div className="floating-card status-card">
                <span>
                  {formatBuildingCostDisplayName(activeStatusBuilding.name, activeStatusBuildingCostStatus)}
                </span>
                <span>{project.objects.length} blueprints total</span>
                <span>{selectionCount ? `${selectionCount} selected` : "No selection"}</span>
                <span>{viewport.zoom.toFixed(2)}x</span>
                <span>{spacePressed ? "Pan ready" : message}</span>
              </div>
            </div>
          </div>
        </div>
      </main>

      <aside className={`drawer drawer-left ${leftPanelOpen && !focusMode ? "open" : "closed"}`}>
        <div className="drawer-handle">
          <button className="drawer-tab" onClick={() => setLeftPanelOpen((current) => !current)}>
            {leftPanelOpen ? "Hide Tools" : "Tools"}
          </button>
          <button
            className={leftPanelPinned ? "pin-toggle active" : "pin-toggle"}
            onClick={() => setLeftPanelPinned((current) => !current)}
          >
            {leftPanelPinned ? "Pinned" : "Pin"}
          </button>
        </div>
        <div className="drawer-content">
          <div className="panel-stack">
            <section className="panel hero">
              <p className="eyebrow">Bellwright Settlement Planner</p>
              <h1>Map Setup</h1>
              <p className="subtle">
                Keep this drawer closed while planning, then open it only when you need setup, masks, or imports.
              </p>
              <p className="status-note">{message}</p>
            </section>

            <section className="panel">
              <h2>Project</h2>
              <label className="field">
                <span>Map image</span>
                <input type="file" accept="image/*" onChange={(event) => void handleMapAsset(event)} />
              </label>
              <div className="stats">
                <span>{project.map.source ? project.map.source.name : "No map loaded"}</span>
                <span>{project.map.metersPerPixel.toFixed(4)} m/px</span>
              </div>
              <div className="button-grid">
                <button onClick={saveLocal}>Save Local</button>
                <button onClick={loadLocal}>Load Local</button>
                <button onClick={exportJson}>Export JSON</button>
                <button onClick={exportPng}>Export PNG</button>
                <button disabled={!project.objects.length} onClick={() => setShowResourceSheet(true)}>
                  Resource Sheet
                </button>
                <button disabled={!project.objects.length} onClick={exportLayoutBuildCostsExcel}>
                  Export Layout Costs
                </button>
                <label className="button-like">
                  Import JSON
                  <input type="file" accept="application/json" onChange={(event) => void importJson(event)} />
                </label>
                <button className="danger" onClick={resetProject}>
                  Reset Project
                </button>
              </div>
            </section>

            <section className="panel">
              <h2>Calibration</h2>
              <p className="subtle">Click two points in calibrate mode, then enter the real-world distance between them.</p>
              <label className="field">
                <span>Distance in meters</span>
                <input value={calibrationDistance} onChange={(event) => setCalibrationDistance(event.target.value)} />
              </label>
              <div className="stats">
                <span>{calibrationPoints.length} / 2 points chosen</span>
                <span>
                  {calibrationPoints.length === 2 ? `${distance(calibrationPoints[0], calibrationPoints[1]).toFixed(1)} px` : "Waiting"}
                </span>
              </div>
              <div className="button-grid">
                <button onClick={commitCalibration}>Apply Scale</button>
                <button onClick={() => setCalibrationPoints([])}>Clear Points</button>
              </div>
            </section>

            <section className="panel">
              <h2>Blueprint Library</h2>
              <p className="subtle">
                Source: {buildingLibrary.source}. {buildingLibrary.notes ?? "Adjust sizes in the inspector or import a measured library."}
              </p>
              <p className="subtle">
                Build-cost dataset: {buildCostSummary.sourced} sourced, {buildCostSummary["no-cost"]} no-cost, {buildCostSummary.partial} partial,{" "}
                {buildCostSummary.unknown} unknown.
              </p>
              <label className="field">
                <span>Search blueprints</span>
                <input
                  value={buildingFilter}
                  onChange={(event) => setBuildingFilter(event.target.value)}
                  placeholder="Filter by name or tag"
                />
              </label>
              <div className="stats">
                <span>{visibleBuildings.length} shown</span>
                <span>{buildingLibrary.buildings.length} total</span>
              </div>
              <div className="button-grid">
                <button onClick={exportBuildingLibrary}>Export Library</button>
                <button onClick={exportBuildCostsExcel}>Export Costs Excel</button>
                <label className="button-like">
                  Import Library
                  <input type="file" accept="application/json" onChange={(event) => void importBuildingLibrary(event)} />
                </label>
              </div>
              <div className="palette">
                {visibleBuildings.map((building) => (
                  (() => {
                    const costEntry = currentBuildingCostRowsById.get(building.id)?.costEntry ?? null;
                    const costStatus = costEntry?.status ?? "unknown";
                    return (
                      <button
                        key={building.id}
                        className={selectedBuildingId === building.id ? "building-card active" : "building-card"}
                        onClick={() => {
                          setSelectedBuildingId(building.id);
                          setMode("place");
                        }}
                      >
                        <strong>{formatBuildingCostDisplayName(building.name, costStatus)}</strong>
                        <div className="building-meta">
                          <span>
                            {building.widthMeters}m x {building.heightMeters}m
                          </span>
                          <span className={`cost-status-chip ${costStatus}`}>{formatBuildCostStatus(costStatus)}</span>
                        </div>
                        <small>{building.tags.join(", ")}</small>
                      </button>
                    );
                  })()
                ))}
                {visibleBuildings.length === 0 ? <p className="subtle">No buildings match that filter.</p> : null}
              </div>
            </section>

            <section className="panel">
              <h2>Terrain Layers</h2>
              {(Object.keys(project.layers) as TerrainLayerKey[]).map((key) => {
                const layer = project.layers[key];
                return (
                  <div key={key} className="layer-card">
                    <div className="layer-head">
                      <strong>{LAYER_META[key].label}</strong>
                      <label className="checkbox">
                        <input
                          type="checkbox"
                          checked={layer.visible}
                          onChange={(event) =>
                            setProject((current) => ({
                              ...current,
                              layers: {
                                ...current.layers,
                                [key]: { ...current.layers[key], visible: event.target.checked },
                              },
                            }))
                          }
                        />
                        Visible
                      </label>
                    </div>
                    <p className="subtle">{LAYER_META[key].description}</p>
                    <label className="field">
                      <span>Mask image</span>
                      <input type="file" accept="image/*" onChange={(event) => void handleLayerAsset(key, event)} />
                    </label>
                    <label className="field">
                      <span>Opacity</span>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.05"
                        value={layer.opacity}
                        onChange={(event) =>
                          setProject((current) => ({
                            ...current,
                            layers: {
                              ...current.layers,
                              [key]: { ...current.layers[key], opacity: Number(event.target.value) },
                            },
                          }))
                        }
                      />
                    </label>
                  </div>
                );
              })}
            </section>

            <section className="panel">
              <h2>Validation Settings</h2>
              <label className="field">
                <span>Tolerance meters</span>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={project.settings.toleranceMeters}
                  onChange={(event) =>
                    setProject((current) => ({
                      ...current,
                      settings: { ...current.settings, toleranceMeters: Number(event.target.value) },
                    }))
                  }
                />
              </label>
              <label className="field">
                <span>Spacing buffer meters</span>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={project.settings.spacingBufferMeters}
                  onChange={(event) =>
                    setProject((current) => ({
                      ...current,
                      settings: { ...current.settings, spacingBufferMeters: Number(event.target.value) },
                    }))
                  }
                />
              </label>
              <label className="field">
                <span>Coordinate square meters</span>
                <input
                  type="number"
                  min="5"
                  step="5"
                  value={project.settings.gridSquareMeters}
                  onChange={(event) =>
                    setProject((current) => ({
                      ...current,
                      settings: {
                        ...current.settings,
                        gridSquareMeters: Math.max(5, Number(event.target.value) || 5),
                      },
                    }))
                  }
                />
              </label>
              <label className="field">
                <span>UI scale</span>
                <input
                  type="range"
                  min="0.75"
                  max="1.75"
                  step="0.05"
                  value={project.settings.uiScale}
                  onChange={(event) => updateUiScale(Number(event.target.value))}
                />
              </label>
              <div className="stats">
                <span>{Math.round(project.settings.uiScale * 100)}%</span>
                <button onClick={() => updateUiScale(1)}>Reset UI Size</button>
              </div>
            </section>
          </div>
        </div>
      </aside>

      <aside className={`drawer drawer-right ${rightPanelOpen && !focusMode ? "open" : "closed"}`}>
        <div className="drawer-handle">
          <button className="drawer-tab" onClick={() => setRightPanelOpen((current) => !current)}>
            {rightPanelOpen ? "Hide Inspector" : "Inspect"}
          </button>
          <button
            className={rightPanelPinned ? "pin-toggle active" : "pin-toggle"}
            onClick={() => setRightPanelPinned((current) => !current)}
          >
            {rightPanelPinned ? "Pinned" : "Pin"}
          </button>
        </div>
        <div className="drawer-content">
          <div className="panel-stack">
            <section className="panel">
              <h2>Blueprint Inspector</h2>
              {selectedObject ? (
                <>
                  <div className="stats">
                    <span>
                      {selectedObjectBuilding
                        ? formatBuildingCostDisplayName(selectedObjectBuilding.name, selectedObjectCostStatus ?? "unknown")
                        : selectedObject.type}
                    </span>
                    <span className={`chip ${selectedObject.validation}`}>{selectedObject.validation}</span>
                  </div>
                  <div className="stats">
                    <span>
                      Workers{" "}
                      {selectedObjectCapacityEntry?.workers === null || selectedObjectCapacityEntry?.workers === undefined
                        ? "Unknown"
                        : selectedObjectCapacityEntry.workers}
                    </span>
                    <span>
                      Housing{" "}
                      {selectedObjectCapacityEntry?.housingSlots === null ||
                      selectedObjectCapacityEntry?.housingSlots === undefined
                        ? "Unknown"
                        : selectedObjectCapacityEntry.housingSlots}
                    </span>
                  </div>
                  <label className="field">
                    <span>X (px)</span>
                    <input
                      type="number"
                      value={selectedObject.x}
                      onChange={(event) => updateSelectedObject({ x: Number(event.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span>Y (px)</span>
                    <input
                      type="number"
                      value={selectedObject.y}
                      onChange={(event) => updateSelectedObject({ y: Number(event.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span>Rotation</span>
                    <input
                      type="number"
                      step="15"
                      value={selectedObject.rotation}
                      onChange={(event) => updateSelectedObject({ rotation: Number(event.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span>Width meters</span>
                    <input
                      type="number"
                      step="0.5"
                      value={selectedObject.widthMeters}
                      onChange={(event) => updateSelectedObject({ widthMeters: Number(event.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span>Height meters</span>
                    <input
                      type="number"
                      step="0.5"
                      value={selectedObject.heightMeters}
                      onChange={(event) => updateSelectedObject({ heightMeters: Number(event.target.value) })}
                    />
                  </label>
                  <div className="button-grid">
                    <button onClick={exportSelectedBuildCostExcel}>Resource Cost</button>
                    <button disabled={!project.objects.length} onClick={() => setShowResourceSheet(true)}>
                      Resource Sheet
                    </button>
                    <button disabled={!project.objects.length} onClick={exportLayoutBuildCostsExcel}>
                      Layout Costs
                    </button>
                    <button onClick={() => updateSelectedObject({ rotation: (selectedObject.rotation + 90) % 360 })}>
                      Rotate 90
                    </button>
                    <button onClick={duplicateSelected}>Duplicate</button>
                    <button className="danger" onClick={deleteSelected}>
                      Delete
                    </button>
                  </div>
                  <div className="notes">
                    {selectedObject.notes.map((note) => (
                      <p key={note}>{note}</p>
                    ))}
                  </div>
                </>
              ) : selectionCount > 1 ? (
                <>
                  <div className="stats">
                    <span>{selectionCount} blueprints selected</span>
                    <span>{project.objects.length} total</span>
                  </div>
                  <p className="subtle">
                    Drag empty space in move mode to select a group, or hold `Shift` while clicking to add buildings one
                    by one.
                  </p>
                  <div className="button-grid">
                    <button onClick={duplicateSelected}>Duplicate Group</button>
                    <button className="danger" onClick={deleteSelected}>
                      Delete Selected
                    </button>
                    <button onClick={() => setSelectedObjectIds([])}>Clear Selection</button>
                  </div>
                </>
              ) : (
                <p className="subtle">
                  Click any placed blueprint to edit it. Drag empty space in move mode to box-select, or hold `Shift`
                  while clicking to build a multi-selection.
                </p>
              )}
            </section>

            <section className="panel">
              <h2>Layout Resource Tiers</h2>
              <div className="summary-chip-grid">
                <div className="summary-chip">
                  <span>Population</span>
                  <strong>
                    {formatKnownTotal(
                      "",
                      layoutPopulationWorkerSummary.populationTotal,
                      layoutPopulationWorkerSummary.unknownPopulationBuildings,
                    ).trim()}
                  </strong>
                </div>
                <div className="summary-chip">
                  <span>Workers</span>
                  <strong>
                    {formatKnownTotal("", layoutPopulationWorkerSummary.workerTotal, layoutPopulationWorkerSummary.unknownWorkerBuildings).trim()}
                  </strong>
                </div>
                <div className="summary-chip">
                  <span>Balance</span>
                  <strong>{layoutPopulationWorkerSummary.populationTotal - layoutPopulationWorkerSummary.workerTotal}</strong>
                </div>
              </div>
              <div className="tier-summary-list">
                {layoutTierSummary
                  .filter((tier) => tier.resourceTypes > 0)
                  .map((tier) => (
                    <div key={tier.tier} className="tier-summary-row">
                      <span className={`cost-status-chip ${tier.tier}`}>{tier.label}</span>
                      <strong>{tier.totalAmount}</strong>
                      <span>{tier.resourceTypes} resource types</span>
                    </div>
                  ))}
                {!layoutTierSummary.some((tier) => tier.resourceTypes > 0) ? (
                  <p className="subtle">Place buildings to see live Tier 1, 2, and 3 totals here.</p>
                ) : null}
              </div>
              <div className="button-grid">
                <button disabled={!project.objects.length} onClick={() => setShowResourceSheet(true)}>
                  Open Resource Sheet
                </button>
                <button disabled={!project.objects.length} onClick={exportLayoutBuildCostsExcel}>
                  Export Resource Sheet
                </button>
              </div>
            </section>

            <section className="panel">
              <h2>Project Summary</h2>
              <div className="summary-grid">
                <span>Map</span>
                <strong>{project.map.source?.name ?? "None loaded"}</strong>
                <span>Scale</span>
                <strong>{project.map.metersPerPixel.toFixed(4)} m/px</strong>
                <span>Blueprints</span>
                <strong>{project.objects.length}</strong>
                <span>Selected</span>
                <strong>{selectionCount}</strong>
                <span>Tolerance</span>
                <strong>{project.settings.toleranceMeters} m</strong>
                <span>Spacing</span>
                <strong>{project.settings.spacingBufferMeters} m</strong>
              </div>
            </section>
          </div>
        </div>
      </aside>

      {showResourceSheet ? (
        <div className="resource-sheet-overlay" onClick={() => setShowResourceSheet(false)}>
          <div className="resource-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="resource-sheet-header">
              <div>
                <p className="eyebrow">Current Layout</p>
                <h2>Resource Cost Sheet</h2>
                <p className="subtle">
                  {project.objects.length} placed blueprints across {layoutBuildingRows.length} building types.
                </p>
              </div>
              <div className="floating-bar">
                <button onClick={exportLayoutBuildCostsExcel}>Export Resource Sheet</button>
                <button onClick={() => setShowResourceSheet(false)}>Close</button>
              </div>
            </div>

            <div className="resource-metric-grid">
              <div className="resource-metric-card">
                <span>Population</span>
                <strong>{layoutPopulationWorkerSummary.populationTotal}</strong>
                <small>
                  {layoutPopulationWorkerSummary.unknownPopulationBuildings
                    ? `${layoutPopulationWorkerSummary.unknownPopulationBuildings} housing buildings still undocumented`
                    : "All known housing slots counted"}
                </small>
              </div>
              <div className="resource-metric-card">
                <span>Workers</span>
                <strong>{layoutPopulationWorkerSummary.workerTotal}</strong>
                <small>
                  {layoutPopulationWorkerSummary.unknownWorkerBuildings
                    ? `${layoutPopulationWorkerSummary.unknownWorkerBuildings} worker buildings still undocumented`
                    : "All known worker slots counted"}
                </small>
              </div>
              <div className="resource-metric-card">
                <span>Housing Balance</span>
                <strong>{layoutPopulationWorkerSummary.populationTotal - layoutPopulationWorkerSummary.workerTotal}</strong>
                <small>Population minus worker slots</small>
              </div>
            </div>

            <div className="resource-tier-grid">
              {layoutTierSummary.map((tier) => (
                <div key={tier.tier} className="resource-tier-card">
                  <span className={`cost-status-chip ${tier.tier}`}>{tier.label}</span>
                  <strong>{tier.totalAmount}</strong>
                  <small>{tier.resourceTypes} resource types</small>
                </div>
              ))}
            </div>

            <div className="resource-sheet-sections">
              {layoutTierSummary
                .filter((tier) => tier.resourceTypes > 0)
                .map((tier) => (
                  <section key={tier.tier} className="resource-sheet-section">
                    <div className="resource-section-head">
                      <h3>{tier.label} Resources</h3>
                      <span>{tier.totalAmount} total</span>
                    </div>
                    <div className="resource-material-list">
                      {(layoutTierBuckets.get(tier.tier) ?? []).map((row) => (
                        <div key={`${tier.tier}-${row.material}`} className="resource-material-row">
                          <span>{row.material}</span>
                          <strong>{row.amount}</strong>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
            </div>

            <section className="resource-sheet-section">
              <div className="resource-section-head">
                <h3>Buildings On Current Map</h3>
                <span>{layoutBuildingRows.length} building types</span>
              </div>
              <div className="resource-table-wrap">
                <table className="resource-table">
                  <thead>
                    <tr>
                      <th>Building</th>
                      <th>Count</th>
                      <th>Workers</th>
                      <th>Housing</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {layoutBuildingRows.length ? (
                      layoutBuildingRows.map(({ building, count, costEntry, capacityEntry }) => (
                        <tr key={building.id}>
                          <td>{building.name}</td>
                          <td>{count}</td>
                          <td>
                            {capacityEntry?.workers === null || capacityEntry?.workers === undefined
                              ? "Unknown"
                              : capacityEntry.workers * count}
                          </td>
                          <td>
                            {capacityEntry?.housingSlots === null || capacityEntry?.housingSlots === undefined
                              ? "Unknown"
                              : capacityEntry.housingSlots * count}
                          </td>
                          <td>{formatBuildCostStatus(costEntry?.status ?? "unknown")}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={5}>Place buildings on the map to populate the resource sheet.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
