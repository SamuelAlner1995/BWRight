export type ValidationState = "valid" | "warning" | "invalid";
export type TerrainLayerKey =
  | "buildableMask"
  | "waterMask"
  | "slopeMask"
  | "blockedMask";

export type TerrainRuleMode = "allow" | "forbid" | "warn";

export interface BuildingDefinition {
  id: string;
  name: string;
  widthMeters: number;
  heightMeters: number;
  tags: string[];
  color: string;
}

export interface BuildingLibraryFile {
  version: number;
  source: string;
  notes?: string;
  buildings: BuildingDefinition[];
}

export interface BuildMaterialCost {
  material: string;
  amount: number;
}

export type BuildCostStatus = "sourced" | "partial" | "no-cost" | "unknown";

export interface BuildingCostEntry {
  buildingId: string;
  buildingName: string;
  pageTitle: string | null;
  sourceUrl: string | null;
  status: BuildCostStatus;
  notes?: string;
  materials: BuildMaterialCost[];
}

export interface BuildingCostLibrary {
  version: number;
  source: string;
  retrievedAt: string;
  notes?: string;
  entries: BuildingCostEntry[];
}

export interface BuildingCapacityEntry {
  buildingId: string;
  buildingName: string;
  pageTitle: string | null;
  sourceUrl: string | null;
  workers: number | null;
  housingSlots: number | null;
  notes?: string[];
}

export interface BuildingCapacityLibrary {
  version: number;
  source: string;
  retrievedAt: string;
  notes?: string;
  entries: BuildingCapacityEntry[];
}

export type MaterialTierStatus = "tier1" | "tier2" | "tier3" | "special" | "unknown";

export interface MaterialTierEntry {
  material: string;
  tier: MaterialTierStatus;
  notes?: string;
}

export interface MaterialTierLibrary {
  version: number;
  source: string;
  retrievedAt: string;
  notes?: string;
  entries: MaterialTierEntry[];
}

export interface PlacedObject {
  id: string;
  type: string;
  x: number;
  y: number;
  rotation: number;
  widthMeters: number;
  heightMeters: number;
  validation: ValidationState;
  notes: string[];
}

export interface SerializedImageAsset {
  name: string;
  dataUrl: string;
  width: number;
  height: number;
}

export interface ProjectLayer {
  asset: SerializedImageAsset | null;
  visible: boolean;
  opacity: number;
  mode: TerrainRuleMode;
}

export interface PlannerProject {
  map: {
    source: SerializedImageAsset | null;
    metersPerPixel: number;
  };
  settings: {
    toleranceMeters: number;
    spacingBufferMeters: number;
    showCoordinateGrid: boolean;
    gridSquareMeters: number;
    uiScale: number;
  };
  layers: Record<TerrainLayerKey, ProjectLayer>;
  objects: PlacedObject[];
}
