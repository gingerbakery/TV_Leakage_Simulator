import { LeakMarkerOcclusion } from './leak-marker-occlusion'
import { projectBlockerDrag, type BlockerDrawingSurface } from './blocker-drawing'
import { leakPreviewArrowSegments } from './leak-preview-paths'
import { ObserverViewCamera, observerViewPose, captureObserverCamera, restoreObserverCamera } from './observer-view-camera'
import { createCandidateReceiver } from '@/features/leak-preview/leak-preview-model'
import { leakPreviewDisplayStyle } from './leak-preview-display-style'
import { filterLeakDisplay } from '@/features/leak-preview/leak-display-filter'
import { leakPreviewPointsInRoi } from './leak-preview-roi'
import { pickLeakPreviewPoint } from './leak-preview-picking'
import { groupObserverMarkers, createObserverObservationIndex, resolveDisplayedObserverPoint } from '@/features/leak-preview/observer-point-selection'
import { FullViewPipFrame } from './full-view-pip-frame'
import { fullViewPipRect, type FullViewPipSize } from './full-view-pip-layout'
import { expandBlockerGroups } from '@/features/leak-preview/blocker-groups'
import { previewBlockersChanged } from '@/features/leak-preview/leak-preview-signature'
import { findCadHoleLoops, pickRoundCadHole, type CadHoleLoop } from '@/features/leak-preview/hole-recognition'
import { syncBlockerDisplays, syncBlockerSectionCaps, pickBlocker } from './blocker-display'
import { isLeakPreviewPointHighlighted, observerProbeSummary, verifiedLeakPreviewSurfacePoints } from '@/features/leak-preview/leak-preview-model'
import { clipEmitterDisplayToRoi, emitterPointInRoi } from './emitter-roi-display'
import { HelpTooltip } from '@/components/common/help-tooltip'
import { applyRayObjectOcclusion } from './ray-object-display'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ACESFilmicToneMapping,
  ArrowHelper,
  Box3,
  BoxGeometry,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Euler,
  Float32BufferAttribute,
  Group,
  HemisphereLight,
  LinearFilter,
  LineBasicMaterial,
  LineSegments,
  MathUtils,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  MOUSE,
  NearestFilter,
  OrthographicCamera,
  Plane,
  PlaneGeometry,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  ShapeUtils,
  SphereGeometry,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Points,
  PointsMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
  type Object3D,
} from 'three'

import type {
  EmitterSpec,
  RayTraceResult,
  ReceiverGrid,
  ReceiverSpec,
  SceneComponent,
  ScenePayload,
  SectionCapResponse,
  Vec3,
} from '@/api'
import { apiClient } from '@/api'
import type { ViewerCameraFrame } from '@/features/raytracing'
import {
  getLeakPreviewBounds,
} from '@/features/leak-preview/leak-preview-geometry'
import {
  createLeakPreviewBodyEmitters,
} from '@/features/leak-preview/leak-preview-model'
import {
  leakPreviewStore,
  useLeakPreviewStore,
} from '@/features/leak-preview/leak-preview-store'
import { LOCAL_FORWARD_EMITTER_ID, rayObjectDisplayName } from '@/features/raytracing/ray-tracing-model'
import {
  buildRayPathVisualization,
  rayPathFilterOrder,
  rayPathStyles,
} from '@/features/results/ray-paths'
import {
  receiverGridLuminanceValues,
  receiverHeatmap3dCommonPeak,
  receiverHeatmap3dRgba,
  receiverHeatmapGridChanged,
} from '@/features/results/receiver-heatmap-3d'
import { receiverConeLuminanceMultiplier } from '@/features/results/receiver-heatmap'
import {
  findBaseMaterial,
  findSurfaceProperty,
} from '@/features/materials'
import {
  buildRoiClippedGeometries,
  roiClippedSurfaceCentroid,
  type RoiComponentPointTransform,
} from '@/features/roi/roi-clipped-geometry'
import {
  useWorkspaceStore,
  workspaceStore,
  workspaceSelectors,
  type ComponentTransformRule,
  type MaterialAssignment,
  type RoiClipBox,
  type RoiProjectionPlane,
  type RoiScope,
  type RoiView,
} from '@/stores'

import {
  createComponentGeometry,
  createFaceGeometry,
  createFeatureEdgeGeometry,
  findCadSurfaceFaceIds,
  getSceneBounds,
} from './scene-geometry'
import { fitPerspectiveCameraToBounds } from './camera-fit'
import {
  bodyEmitterDirectionFrames,
  createEmitterAimOverlay,
} from './emitter-aim-overlay'
import { emitterSphereDirection } from '@/features/raytracing/emitter-aim'
import { createRoiCapMaterial } from './roi-cap-material'
import { roiSurfaceAppearance } from './roi-surface-appearance'
import { applyFaceDisplayColors, resolveFaceDisplayColors, setDisplayVertexColors } from './face-display-colors'
import { attachBlockerBoxDrawing, attachBlockerDrawingEscape, attachViewerNavigationShortcuts, ViewerTrackballControls, type ViewerNavigationTarget } from './viewer-controls'
import { attachViewerActionShortcuts } from './viewer-shortcuts'
import { createSectionCapOutline } from './section-cap-outline'
import {
  resolveCadFacePick,
  resolveViewerHighlight,
  modifyCadFaceSelection,
  updateCadFaceSelection,
  cadFaceContextSelection,
} from './viewer-selection'
import {
  setObjectClippingPlane,
  viewerSectionAxisNormal,
  viewerSectionAxisRange,
  viewerSectionOffsetRatio,
  viewerSectionPlane,
  viewerSectionPositionMm,
  type ViewerSectionAxis,
  type ViewerSectionAxisRange,
} from './section-view'
import {
  screenBoxSamplePoints,
  screenTriangleIntersectsBox,
  type ViewerScreenPoint,
} from './screen-box-selection'
import {
  cameraFovForPreset,
  DEFAULT_CAMERA_FOV_DEGREES,
  getAxisCameraPresetAxes,
  ISO_CAMERA_AXES,
  REVERSE_ISO_CAMERA_AXES,
  resolveComponentColor,
  surfaceOpacityFromTransparency,
  type AxisCameraPreset,
  type DisplayCameraPreset,
} from './viewer-display'

export type ViewerCameraPreset = DisplayCameraPreset
type RoiCameraPreset = AxisCameraPreset
export type ViewerRenderMode =
  | 'Wireframe'
  | 'Surface'
  | 'Surface + Edge'

export interface RoiBoxSelectionResult {
  clipBox: RoiClipBox
  view: RoiView
}

export interface ViewerComponentContextTarget {
  clientX: number
  clientY: number
  componentId: number
  returnFocusElement: HTMLElement | null
}

export interface ViewerRayObjectContextTarget {
  clientX: number
  clientY: number
  id: string
  kind: 'emitter' | 'receiver'
  returnFocusElement: HTMLElement | null
}

interface ThreeViewerCanvasProps {
  scene: ScenePayload
  cadModelVisible?: boolean
  axisScalePercent: number
  surfaceTransparencyPercent: number
  cameraPreset: ViewerCameraPreset
  cameraRequestId: number
  renderMode: ViewerRenderMode
  roiBoxSelectionArmed: boolean
  roiFaceIds: number[]
  roiScopes: RoiScope[]
  rayTraceResult?: RayTraceResult | null
  highlightedRayTraceResult?: RayTraceResult | null
  editingComponentId?: number | null
  editingComponentMode?: 'material' | 'transform' | null
  onRoiBoxSelection(result: RoiBoxSelectionResult): void
  onCameraFrameChange?(frame: ViewerCameraFrame): void
  onCameraPresetChange?(preset: ViewerCameraPreset): void
  onComponentContextMenu?(target: ViewerComponentContextTarget): void
  onRayObjectContextMenu?(target: ViewerRayObjectContextTarget): void
  onStatusMessage(message: string): void
}

interface ComponentRenderNode {
  center: Vector3
  component: SceneComponent
  depthPriority: number
  edges: LineSegments<BufferGeometry, LineBasicMaterial>
  emitterOverlayRoot: Group
  group: Group
  hiddenEdges: LineSegments<BufferGeometry, LineBasicMaterial>
  materialOverlayRoot: Group
  roiOverlayRoot: Group
  selectionOverlayRoot: Group
  surface: Mesh<BufferGeometry, MeshStandardMaterial>
  transformOverlayRoot: Group
  wireframeFill: Mesh<BufferGeometry, MeshBasicMaterial>
}

interface ViewerRuntime {
  blockerRoot: Group
  blockerSectionRoot: Group
  axisScalePercent: number
  camera: ObserverViewCamera
  controls: ViewerTrackballControls
  leakPreviewRoot: Group
  leakMarkerOcclusion: LeakMarkerOcclusion
  globalOriginAxes: Group
  modelRoot: Group
  nodes: Map<number, ComponentRenderNode>
  originAxisBaseScale: number
  pipCamera: PerspectiveCamera
  pipCompositeCamera: OrthographicCamera
  pipCompositeScene: Scene
  pipDistance: number
  pipLastRenderTime: number
  pipRenderTarget: WebGLRenderTarget
  pipTarget: Vector3
  pipUserAdjusted: boolean
  pipViewportRect: { x: number; y: number; width: number; height: number } | null
  pivotMarkerRoot: Group
  placementRoot: Group
  rayPathRoot: Group
  receiverHeatmapRoot: Group
  raycaster: Raycaster
  renderer: WebGLRenderer
  restoreRenderQuality: (() => void) | null
  roiBoundsMarker: Group
  roiSelectionCameraPose: CameraPose | null
  roiSelectionPreset: RoiCameraPreset | null
  roiSelectionRoot: Group
  roiPreviewKey: string
  roiPreviewRoot: Group
  sectionRoot: Group
  scene: Scene
}

interface CameraPose {
  far: number
  fov: number
  near: number
  position: Vector3
  target: Vector3
  up: Vector3
}

interface ViewerSectionState {
  axis: ViewerSectionAxis
  enabled: boolean
  offsetRatio: number
  reverse: boolean
}

interface ViewerMaterialStyle {
  color: Color
  metalness: number
  roughness: number
}

interface ViewerBoxDrag {
  startX: number
  startY: number
  currentX: number
  currentY: number
}


interface FacePlacementFrame {
  center: [number, number, number]
  height: number
  normal: [number, number, number]
  uAxis: [number, number, number]
  vAxis: [number, number, number]
  width: number
}

const wireframeSurfaceOpacity = 0.75
const selectedWireframeSurfaceOpacity = 0.82
const surfaceEdgeColor = 0x000000
const wireframeEdgeColor = 0xb9d5e8
const emitterOverlayColor = 0xfacc15
const emitterDirectionColor = 0xffb000
// The "this part is selected / being edited" tint is amber/gold
// (0xfacc15 and friends, see `highlightColor` below) - a face selected
// *within* that part needs to read as a clearly separate highlight instead
// of blending into the part's own glow, so these use the complementary
// blue side of the wheel instead. Three shades mirror the original amber
// trio's relative saturation/darkness (armed pick > editing > plain select).
const selectedFaceHighlightColorArmed = 0x2563eb
const selectedFaceHighlightColorEditing = 0x3b82f6
const selectedMaterialFaceHighlightColor = 0xff8a00
// NX-style whole-component selection: a bright orange surface wash plus a
// crisp orange CAD-edge outline stays visible regardless of the part's own
// authored/imported display color.
const selectedComponentSurfaceColor = 0xff8a00
const selectedComponentEdgeColor = 0xffb000
// A saturated cyan reads clearly against both the neutral CAD grays and
// the warm emitter yellow/orange palette, unlike the previous lavender
// purple which tended to wash out against similarly light surfaces.
const receiverOverlayColor = 0x22d3ee

function cameraPresetVectors(preset: RoiCameraPreset): {
  direction: Vector3
  up: Vector3
} {
  const axes = getAxisCameraPresetAxes(preset)
  return {
    direction: new Vector3(...axes.direction),
    up: new Vector3(...axes.up),
  }
}

const roiCameraPresetConfig: Record<
  RoiCameraPreset,
  {
    direction: Vector3
    plane: RoiProjectionPlane
    up: Vector3
    view: Exclude<RoiView, 'coordinate'>
  }
> = {
  XY: {
    ...cameraPresetVectors('XY'),
    plane: 'xy',
    view: 'front_xy',
  },
  '-XY': {
    ...cameraPresetVectors('-XY'),
    plane: 'xy',
    view: 'back_neg_xy',
  },
  YZ: {
    ...cameraPresetVectors('YZ'),
    plane: 'yz',
    view: 'front_yz',
  },
  '-YZ': {
    ...cameraPresetVectors('-YZ'),
    plane: 'yz',
    view: 'back_neg_yz',
  },
  ZX: {
    ...cameraPresetVectors('ZX'),
    plane: 'zx',
    view: 'back_neg_zx',
  },
  '-ZX': {
    ...cameraPresetVectors('-ZX'),
    plane: 'zx',
    view: 'front_zx',
  },
}

function disposeMaterial(material: Material | Material[]): void {
  if (Array.isArray(material)) {
    material.forEach((item) => item.dispose())
  } else {
    material.dispose()
  }
}

function disposeObject(object: Object3D): void {
  object.traverse((child) => {
    if (child instanceof Mesh || child instanceof LineSegments || child instanceof Points) {
      const ownedTexture = child.userData.ownedTexture as CanvasTexture | undefined
      ownedTexture?.dispose()
      if (child.userData.sharedGeometry !== true) {
        child.geometry.dispose()
      }
      if (child instanceof Points && child.material instanceof PointsMaterial) {
        child.material.map?.dispose()
      }
      disposeMaterial(child.material)
    } else if (child instanceof Sprite) {
      child.material.map?.dispose()
      child.material.dispose()
    }
  })
}

function createLeakPreviewDotTexture(halo: boolean): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const context = canvas.getContext('2d')
  if (context) {
    context.translate(32, 32)
    context.rotate(-Math.PI / 7)
    context.scale(1, .74)
    const gradient = context.createRadialGradient(-3, 1, 0, 0, 0, 32)
    if (halo) {
      // Keep the dark edge close to the core, then fade into a yellow glow.
      gradient.addColorStop(0, 'rgba(32, 25, 6, .55)')
      gradient.addColorStop(.34, 'rgba(32, 25, 6, .35)')
      gradient.addColorStop(.42, 'rgba(255, 213, 35, .22)')
      gradient.addColorStop(.66, 'rgba(255, 224, 55, .13)')
      gradient.addColorStop(1, 'rgba(255, 224, 55, 0)')
    } else {
      gradient.addColorStop(0, 'rgba(255, 255, 255, 1)')
      gradient.addColorStop(.28, 'rgba(255, 255, 255, .98)')
      gradient.addColorStop(.52, 'rgba(255, 255, 255, .72)')
      gradient.addColorStop(.78, 'rgba(255, 255, 255, .23)')
      gradient.addColorStop(1, 'rgba(255, 255, 255, 0)')
    }
    context.fillStyle = gradient
    context.fillRect(-32, -32, 64, 64)
  }
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  return texture
}

interface SectionLoop {
  componentId: number | null
  points2d: Vector2[]
  points3d: Vector3[]
  area: number
}

function sectionPoint2d(point: Vector3, axis: ViewerSectionAxis): Vector2 {
  if (axis === 'x') return new Vector2(point.y, point.z)
  if (axis === 'y') return new Vector2(point.z, point.x)
  return new Vector2(point.x, point.y)
}

function signedPolygonArea(points: Vector2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    area += current.x * next.y - next.x * current.y
  }
  return area * 0.5
}

function pointInsidePolygon(point: Vector2, polygon: Vector2[]): boolean {
  let inside = false
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const a = polygon[index]
    const b = polygon[previous]
    const crosses =
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    if (crosses) inside = !inside
  }
  return inside
}

function orientSectionLoop(loop: SectionLoop, clockwise: boolean): SectionLoop {
  const isClockwise = loop.area < 0
  if (isClockwise === clockwise) return loop
  return {
    ...loop,
    points2d: [...loop.points2d].reverse(),
    points3d: [...loop.points3d].reverse(),
    area: -loop.area,
  }
}

function clipSectionPolygon(
  source: Vector3[],
  clipBox: RoiClipBox,
): Vector3[] {
  const boundaries: Array<{
    axis: 'x' | 'y' | 'z'
    bound: number
    keepGreater: boolean
  }> = [
    { axis: 'x', bound: clipBox.xMin, keepGreater: true },
    { axis: 'x', bound: clipBox.xMax, keepGreater: false },
    { axis: 'y', bound: clipBox.yMin, keepGreater: true },
    { axis: 'y', bound: clipBox.yMax, keepGreater: false },
  ]
  if (!clipBox.zUnbounded && clipBox.zMin !== undefined) {
    boundaries.push({ axis: 'z', bound: clipBox.zMin, keepGreater: true })
  }
  if (!clipBox.zUnbounded && clipBox.zMax !== undefined) {
    boundaries.push({ axis: 'z', bound: clipBox.zMax, keepGreater: false })
  }
  let polygon = source.map((point) => point.clone())
  for (const boundary of boundaries) {
    if (polygon.length === 0) break
    const clipped: Vector3[] = []
    for (let index = 0; index < polygon.length; index += 1) {
      const start = polygon[index]
      const end = polygon[(index + 1) % polygon.length]
      const startValue = start[boundary.axis]
      const endValue = end[boundary.axis]
      const startInside = boundary.keepGreater
        ? startValue >= boundary.bound
        : startValue <= boundary.bound
      const endInside = boundary.keepGreater
        ? endValue >= boundary.bound
        : endValue <= boundary.bound
      if (startInside) clipped.push(start.clone())
      if (startInside === endInside) continue
      const denominator = endValue - startValue
      if (Math.abs(denominator) < 1e-12) continue
      const ratio = (boundary.bound - startValue) / denominator
      clipped.push(start.clone().lerp(end, ratio))
    }
    polygon = clipped
  }
  return polygon
}

function createSectionCapGeometry(
  response: SectionCapResponse,
  axis: ViewerSectionAxis,
  roiClipBoxes: RoiClipBox[],
  componentId: number | null,
): BufferGeometry {
  const loops: SectionLoop[] = response.contours
    .filter(
      (contour) =>
        contour.component_id === componentId && contour.points.length >= 3,
    )
    .map((contour) => {
      const points3d = contour.points.map((point) => new Vector3(...point))
      const points2d = points3d.map((point) => sectionPoint2d(point, axis))
      return {
        componentId: contour.component_id,
        points2d,
        points3d,
        area: signedPolygonArea(points2d),
      }
    })
  const positions: number[] = []
  const indices: number[] = []
  for (let loopIndex = 0; loopIndex < loops.length; loopIndex += 1) {
    const loop = loops[loopIndex]
    const containers = loops
      .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
      .filter(
        ({ candidate, candidateIndex }) =>
          candidateIndex !== loopIndex &&
          candidate.componentId === loop.componentId &&
          Math.abs(candidate.area) > Math.abs(loop.area) &&
          pointInsidePolygon(loop.points2d[0], candidate.points2d),
      )
    if (containers.length % 2 !== 0) continue
    const outer = orientSectionLoop(loop, true)
    const holes = loops
      .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
      .filter(({ candidate, candidateIndex }) => {
        if (
          candidateIndex === loopIndex ||
          candidate.componentId !== loop.componentId ||
          Math.abs(candidate.area) >= Math.abs(loop.area) ||
          !pointInsidePolygon(candidate.points2d[0], loop.points2d)
        ) return false
        const between = loops.some(
          (middle, middleIndex) =>
            middleIndex !== loopIndex &&
            middleIndex !== candidateIndex &&
            middle.componentId === loop.componentId &&
            Math.abs(middle.area) < Math.abs(loop.area) &&
            Math.abs(middle.area) > Math.abs(candidate.area) &&
            pointInsidePolygon(candidate.points2d[0], middle.points2d) &&
            pointInsidePolygon(middle.points2d[0], loop.points2d),
        )
        return !between
      })
      .map(({ candidate }) => orientSectionLoop(candidate, false))
    const combined = [outer, ...holes]
    const combinedPoints = combined.flatMap((item) => item.points3d)
    const faces = ShapeUtils.triangulateShape(
      outer.points2d,
      holes.map((hole) => hole.points2d),
    )
    for (const face of faces) {
      const triangle = face.map((index) => combinedPoints[index])
      const polygons =
        roiClipBoxes.length > 0
          ? roiClipBoxes.map((clipBox) => clipSectionPolygon(triangle, clipBox))
          : [triangle]
      for (const polygon of polygons) {
        if (polygon.length < 3) continue
        const baseIndex = positions.length / 3
        for (const point of polygon) positions.push(point.x, point.y, point.z)
        for (let index = 1; index < polygon.length - 1; index += 1) {
          indices.push(baseIndex, baseIndex + index, baseIndex + index + 1)
        }
      }
    }
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}

function sectionCapDisplayColor(
  componentId: number | null,
  components: SceneComponent[],
  colorOverrides: Record<number, string>,
): Color {
  const componentIndex = components.findIndex(
    (component) => component.component_id === componentId,
  )
  const component = componentIndex >= 0 ? components[componentIndex] : undefined
  const override = componentId === null ? undefined : colorOverrides[componentId]
  const baseColor = override
    ? Number.parseInt(override.replace('#', ''), 16)
    : resolveComponentColor(component, componentIndex)
  return new Color(baseColor).multiplyScalar(0.85)
}

function addSectionCapGeometry(
  sectionRoot: Group,
  response: SectionCapResponse,
  axis: ViewerSectionAxis,
  roiClipBoxes: RoiClipBox[],
  components: SceneComponent[],
  colorOverrides: Record<number, string>,
): void {
  const componentIds = [
    ...new Set(response.contours.map((contour) => contour.component_id)),
  ]
  for (const componentId of componentIds) {
    const geometry = createSectionCapGeometry(
      response,
      axis,
      roiClipBoxes,
      componentId,
    )
    if (geometry.getAttribute('position').count === 0) {
      geometry.dispose()
      continue
    }
    const sectionColor = sectionCapDisplayColor(
      componentId,
      components,
      colorOverrides,
    )
    const cap = new Mesh(
      geometry,
      new MeshBasicMaterial({
        color: sectionColor,
        depthTest: true,
        depthWrite: true,
        side: DoubleSide,
        toneMapped: false,
      }),
    )
    cap.name = `viewer-section-cap-component-${componentId ?? 'unknown'}`
    cap.renderOrder = 3
    cap.userData.componentId = componentId
    sectionRoot.add(cap,createSectionCapOutline(geometry,`viewer-section-outline-component-${componentId ?? 'unknown'}`))
  }
}

function viewerCameraFrame(runtime: ViewerRuntime): ViewerCameraFrame {
  runtime.camera.updateMatrixWorld(true)
  const normal = runtime.camera.getWorldDirection(new Vector3()).normalize()
  const uAxis = new Vector3()
    .setFromMatrixColumn(runtime.camera.matrixWorld, 0)
    .normalize()
  const vAxis = new Vector3()
    .crossVectors(normal, uAxis)
    .normalize()
  return {
    target: runtime.controls.target.toArray(),
    normal: normal.toArray(),
    uAxis: uAxis.toArray(),
    vAxis: vAxis.toArray(),
  }
}

function createPlacementPlane(
  name: string,
  centerValues: [number, number, number],
  uValues: [number, number, number],
  vValues: [number, number, number],
  normalValues: [number, number, number],
  width: number,
  height: number,
  color: number,
  directionColor: number,
  normalFlip: boolean,
  bothSides: boolean,
  fillOpacity: number,
  alwaysVisible = false,
  showLocalAxes = false,
): Group {
  const root = new Group()
  root.name = name
  const center = new Vector3(...centerValues)
  const uAxis = new Vector3(...uValues).normalize()
  const vAxis = new Vector3(...vValues).normalize()
  const normal = new Vector3(...normalValues)
    .normalize()
    .multiplyScalar(normalFlip ? -1 : 1)
  const halfU = uAxis.clone().multiplyScalar(width / 2)
  const halfV = vAxis.clone().multiplyScalar(height / 2)
  const corners = [
    center.clone().sub(halfU).sub(halfV),
    center.clone().add(halfU).sub(halfV),
    center.clone().add(halfU).add(halfV),
    center.clone().sub(halfU).add(halfV),
  ]
  const surfaceGeometry = new BufferGeometry()
  surfaceGeometry.setFromPoints([
    corners[0],
    corners[1],
    corners[2],
    corners[0],
    corners[2],
    corners[3],
  ])
  const surface = new Mesh(
    surfaceGeometry,
    new MeshBasicMaterial({
      color,
      side: DoubleSide,
      transparent: true,
      opacity: fillOpacity,
      depthTest: !alwaysVisible,
      depthWrite: false,
      toneMapped: false,
    }),
  )
  surface.renderOrder = alwaysVisible ? 82 : 20

  const edgeGeometry = new BufferGeometry()
  edgeGeometry.setFromPoints([
    corners[0],
    corners[1],
    corners[1],
    corners[2],
    corners[2],
    corners[3],
    corners[3],
    corners[0],
  ])
  const edges = new LineSegments(
    edgeGeometry,
    new LineBasicMaterial({
      color,
      transparent: true,
      opacity: 0.96,
      depthTest: !alwaysVisible,
      depthWrite: false,
    }),
  )
  edges.renderOrder = alwaysVisible ? 83 : 21

  const normalLength = MathUtils.clamp(
    Math.min(Math.abs(width), Math.abs(height)) * 0.18,
    2,
    18,
  )
  root.add(surface, edges)
  addEmitterDirectionArrows(
    root,
    name,
    center,
    normal,
    normalLength,
    directionColor,
    bothSides,
    !alwaysVisible,
  )
  if (showLocalAxes) {
    // Keep Receiver X/Y clearly readable while still slightly shorter than
    // the cyan receiving-direction arrow. These exact local axes define the
    // Heatmap horizontal (+X) and vertical (+Y) directions.
    const axisLength = MathUtils.clamp(normalLength * 0.88, 1.8, 15)
    const xArrow = createDirectionArrow(
      `${name}-x-positive`,
      center,
      uAxis,
      axisLength,
      0xef4444,
      !alwaysVisible,
    )
    const yArrow = createDirectionArrow(
      `${name}-y-positive`,
      center,
      vAxis,
      axisLength,
      0x22c55e,
      !alwaysVisible,
    )
    const xLabel = createAxisLabel('X+', '#ef4444', !alwaysVisible)
    const yLabel = createAxisLabel('Y+', '#22c55e', !alwaysVisible)
    xLabel.position.copy(center).addScaledVector(uAxis, axisLength * 0.78)
    yLabel.position.copy(center).addScaledVector(vAxis, axisLength * 0.78)
    xLabel.scale.multiplyScalar(0.88)
    yLabel.scale.multiplyScalar(0.88)
    xLabel.renderOrder = 253
    yLabel.renderOrder = 253
    root.add(xArrow, yArrow, xLabel, yLabel)
  }
  return root
}

function createReceiverHeatmapOverlay(
  receiver: ReceiverSpec,
  grid: ReceiverGrid,
  result: RayTraceResult,
  scale: { minNit: number; maxNit: number },
  mode: 'physical' | 'xray',
  opacity: number,
  interpolation: 'pixel' | 'smooth',
  luminanceMultiplier: number,
  colorMode: 'color' | 'mono',
  clippingPlane: Plane | null,
): Mesh<BufferGeometry, MeshBasicMaterial> | null {
  if (!receiver.u_axis || !receiver.v_axis) return null
  const columns = Math.max(1, Math.trunc(grid.resolution[0]))
  const rows = Math.max(1, Math.trunc(grid.resolution[1]))
  const values = receiverGridLuminanceValues(
    grid,
    result.config.k_abs,
    result.config.k_brdf,
    luminanceMultiplier,
  )
  if (values.length !== columns * rows) return null

  const canvas = document.createElement('canvas')
  canvas.width = columns
  canvas.height = rows
  const context = canvas.getContext('2d')
  if (!context) return null
  const image = context.createImageData(columns, rows)
  image.data.set(receiverHeatmap3dRgba(values, scale, colorMode))
  context.putImageData(image, 0, 0)

  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  texture.generateMipmaps = false
  texture.magFilter = interpolation === 'pixel' ? NearestFilter : LinearFilter
  texture.minFilter = interpolation === 'pixel' ? NearestFilter : LinearFilter

  const center = new Vector3(...receiver.center)
  const uAxis = new Vector3(...receiver.u_axis).normalize()
  const vAxis = new Vector3(...receiver.v_axis).normalize()
  const halfU = uAxis.clone().multiplyScalar(receiver.width_mm / 2)
  const halfV = vAxis.clone().multiplyScalar(receiver.height_mm / 2)
  const corners = [
    center.clone().sub(halfU).sub(halfV),
    center.clone().add(halfU).sub(halfV),
    center.clone().add(halfU).add(halfV),
    center.clone().sub(halfU).add(halfV),
  ]
  const geometry = new BufferGeometry()
  geometry.setFromPoints([
    corners[0], corners[1], corners[2],
    corners[0], corners[2], corners[3],
  ])
  geometry.setAttribute('uv', new Float32BufferAttribute([
    0, 0, 1, 0, 1, 1,
    0, 0, 1, 1, 0, 1,
  ], 2))
  const xray = mode === 'xray'
  const material = new MeshBasicMaterial({
    map: texture,
    color: 0xffffff,
    side: DoubleSide,
    transparent: true,
    opacity,
    depthTest: !xray,
    depthWrite: false,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -8,
    polygonOffsetUnits: -8,
    clippingPlanes: clippingPlane ? [clippingPlane] : null,
  })
  const overlay = new Mesh(geometry, material)
  overlay.name = `receiver-heatmap-3d-${receiver.receiver_id}`
  overlay.renderOrder = xray ? 180 : 76
  overlay.userData.ownedTexture = texture
  overlay.userData.rayObjectKind = 'receiver'
  overlay.userData.rayObjectId = receiver.receiver_id
  return overlay
}

function createDirectionArrow(
  name: string,
  center: Vector3,
  normal: Vector3,
  normalLength: number,
  color: number,
  depthTest = false,
): Group {
  const root = new Group()
  root.name = name
  const direction = normal.clone().normalize()
  const arrowLength = MathUtils.clamp(
    normalLength * 0.58,
    1.5,
    12,
  )
  const arrowHeadLength = MathUtils.clamp(
    arrowLength * 0.3,
    0.45,
    2.8,
  )
  const arrowHeadWidth = MathUtils.clamp(
    arrowLength * 0.18,
    0.28,
    1.5,
  )
  const reference =
    Math.abs(direction.z) < 0.9
      ? new Vector3(0, 0, 1)
      : new Vector3(1, 0, 0)
  const side = new Vector3()
    .crossVectors(direction, reference)
    .normalize()
  const tip = center.clone().addScaledVector(direction, arrowLength)
  const headBase = tip
    .clone()
    .addScaledVector(direction, -arrowHeadLength)
  const left = headBase
    .clone()
    .addScaledVector(side, arrowHeadWidth)
  const right = headBase
    .clone()
    .addScaledVector(side, -arrowHeadWidth)
  const arrow = new LineSegments(
    new BufferGeometry().setFromPoints([
      center,
      tip,
      tip,
      left,
      tip,
      right,
    ]),
    new LineBasicMaterial({
      color,
      transparent: false,
      opacity: 1,
      depthTest,
      depthWrite: false,
      toneMapped: false,
    }),
  )
  // Draw placement directions after every CAD surface. Transparent CAD
  // meshes are sorted late by Three.js and could otherwise blend over the
  // Emitter/Receiver arrows even though the arrows themselves are opaque.
  arrow.renderOrder = 250
  const shaftLength = Math.max(0.2, arrowLength - arrowHeadLength)
  const shaftRadius = MathUtils.clamp(arrowHeadWidth * 0.2, 0.07, 0.3)
  const up = new Vector3(0, 1, 0)
  const solidMaterial = new MeshBasicMaterial({
    color,
    depthTest,
    depthWrite: false,
    toneMapped: false,
  })
  const shaft = new Mesh(
    new CylinderGeometry(shaftRadius, shaftRadius, shaftLength, 14),
    solidMaterial,
  )
  shaft.position.copy(center).addScaledVector(direction, shaftLength / 2)
  shaft.quaternion.setFromUnitVectors(up, direction)
  shaft.renderOrder = 251
  const head = new Mesh(
    new ConeGeometry(arrowHeadWidth, arrowHeadLength, 18),
    solidMaterial.clone(),
  )
  head.position.copy(center).addScaledVector(
    direction,
    shaftLength + arrowHeadLength / 2,
  )
  head.quaternion.setFromUnitVectors(up, direction)
  head.renderOrder = 252
  root.add(arrow, shaft, head)
  return root
}

function addEmitterDirectionArrows(
  root: Group,
  name: string,
  center: Vector3,
  normal: Vector3,
  length: number,
  color: number,
  bothSides: boolean,
  depthTest = false,
): void {
  root.add(createDirectionArrow(
    `${name}-direction`,
    center,
    normal,
    length,
    color,
    depthTest,
  ))
  if (bothSides) {
    root.add(createDirectionArrow(
      `${name}-reverse-direction`,
      center,
      normal.clone().multiplyScalar(-1),
      length,
      color,
      depthTest,
    ))
  }
}

function createFacePatchBoundary(
  scene: ScenePayload,
  faceIds: Iterable<number>,
  center: Vector3,
  normal: Vector3,
  alwaysVisible = true,
): LineSegments<BufferGeometry, LineBasicMaterial> | null {
  const edges = new Map<
    string,
    { count: number; first: number; second: number }
  >()
  for (const faceId of faceIds) {
    const face = scene.mesh.faces[faceId]
    if (!face) continue
    for (let edge = 0; edge < 3; edge += 1) {
      const first = face[edge]
      const second = face[(edge + 1) % 3]
      const key =
        first < second ? `${first}:${second}` : `${second}:${first}`
      const existing = edges.get(key)
      if (existing) existing.count += 1
      else edges.set(key, { count: 1, first, second })
    }
  }

  const positions: number[] = []
  const offset = normal.clone().multiplyScalar(0.02)
  for (const edge of edges.values()) {
    if (edge.count !== 1) continue
    const first = scene.mesh.vertices[edge.first]
    const second = scene.mesh.vertices[edge.second]
    if (!first || !second) continue
    positions.push(
      first[0] - center.x + offset.x,
      first[1] - center.y + offset.y,
      first[2] - center.z + offset.z,
      second[0] - center.x + offset.x,
      second[1] - center.y + offset.y,
      second[2] - center.z + offset.z,
    )
  }
  if (positions.length === 0) return null
  const geometry = new BufferGeometry()
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute(positions, 3),
  )
  const boundary = new LineSegments(
    geometry,
    new LineBasicMaterial({
      color: 0xfbbf24,
      transparent: true,
      opacity: 1,
      depthTest: !alwaysVisible,
      depthWrite: false,
    }),
  )
  boundary.name = 'emitter-face-boundary'
  boundary.renderOrder = 22
  return boundary
}

function resolveFacePlacementFrame(
  scene: ScenePayload,
  faceIds: Iterable<number>,
): FacePlacementFrame | null {
  const points: Vector3[] = []
  const normalSum = new Vector3()
  const centerSum = new Vector3()
  let totalWeight = 0
  let referenceNormal: Vector3 | null = null
  let longestEdge = new Vector3(1, 0, 0)
  let longestEdgeLengthSq = 0

  for (const faceId of faceIds) {
    const face = scene.mesh.faces[faceId]
    const normalValues = scene.mesh.face_normals[faceId]
    if (!face || !normalValues) continue
    const vertices = face
      .map((vertexId) => scene.mesh.vertices[vertexId])
      .filter((vertex): vertex is [number, number, number] =>
        Boolean(vertex),
      )
      .map((vertex) => new Vector3(...vertex))
    if (vertices.length !== 3) continue

    const normal = new Vector3(...normalValues).normalize()
    if (!referenceNormal) referenceNormal = normal.clone()
    if (normal.dot(referenceNormal) < 0) normal.multiplyScalar(-1)
    const weight = Math.max(
      scene.mesh.face_areas_mm2[faceId] ?? 0,
      1e-6,
    )
    const centroid = vertices[0]
      .clone()
      .add(vertices[1])
      .add(vertices[2])
      .multiplyScalar(1 / 3)
    normalSum.addScaledVector(normal, weight)
    centerSum.addScaledVector(centroid, weight)
    totalWeight += weight
    points.push(...vertices)

    for (let edge = 0; edge < 3; edge += 1) {
      const edgeVector = vertices[(edge + 1) % 3]
        .clone()
        .sub(vertices[edge])
      if (edgeVector.lengthSq() > longestEdgeLengthSq) {
        longestEdge = edgeVector
        longestEdgeLengthSq = edgeVector.lengthSq()
      }
    }
  }

  if (points.length === 0 || totalWeight <= 0) return null
  const normal = normalSum.normalize()
  if (normal.lengthSq() < 0.5) return null
  const center = centerSum.multiplyScalar(1 / totalWeight)
  const uAxis = longestEdge
    .sub(normal.clone().multiplyScalar(longestEdge.dot(normal)))
    .normalize()
  if (uAxis.lengthSq() < 0.5) {
    uAxis
      .crossVectors(
        Math.abs(normal.z) < 0.9
          ? new Vector3(0, 0, 1)
          : new Vector3(0, 1, 0),
        normal,
      )
      .normalize()
  }
  const vAxis = new Vector3().crossVectors(normal, uAxis).normalize()
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (const point of points) {
    const relative = point.clone().sub(center)
    const u = relative.dot(uAxis)
    const v = relative.dot(vAxis)
    minU = Math.min(minU, u)
    maxU = Math.max(maxU, u)
    minV = Math.min(minV, v)
    maxV = Math.max(maxV, v)
  }
  const width = Math.max(maxU - minU, 0.5)
  const height = Math.max(maxV - minV, 0.5)
  const planeCenter = center
    .clone()
    .addScaledVector(uAxis, (minU + maxU) / 2)
    .addScaledVector(vAxis, (minV + maxV) / 2)
    .addScaledVector(normal, Math.max(Math.hypot(width, height) * 0.001, 0.015))

  return {
    center: planeCenter.toArray(),
    height,
    normal: normal.toArray(),
    uAxis: uAxis.toArray(),
    vAxis: vAxis.toArray(),
    width,
  }
}

function createAxisLabel(
  text: string,
  color: string,
  depthTest = false,
): Sprite {
  const canvas = document.createElement('canvas')
  canvas.width = 96
  canvas.height = 96
  const context = canvas.getContext('2d')
  if (context) {
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.font = '800 52px Geist, Segoe UI, sans-serif'
    context.textAlign = 'center'
    context.textBaseline = 'middle'
    context.lineWidth = 8
    context.strokeStyle = 'rgba(2, 6, 23, 0.96)'
    context.strokeText(text, 48, 47)
    context.fillStyle = color
    context.fillText(text, 48, 47)
  }

  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  const label = new Sprite(
    new SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest,
      depthWrite: false,
      toneMapped: false,
    }),
  )
  label.scale.set(0.38, 0.38, 1)
  return label
}

function createOrientationGizmo(depthTest = false): Group {
  const gizmo = new Group()
  const renderOrder = depthTest ? 10 : 200
  const up = new Vector3(0, 1, 0)
  const axes = [
    {
      name: 'X',
      color: '#ef4444',
      hex: 0xef4444,
      direction: new Vector3(1, 0, 0),
    },
    {
      name: 'Y',
      color: '#22c55e',
      hex: 0x22c55e,
      direction: new Vector3(0, 1, 0),
    },
    {
      name: 'Z',
      color: '#3b82f6',
      hex: 0x3b82f6,
      direction: new Vector3(0, 0, 1),
    },
  ]

  for (const axis of axes) {
    const material = new MeshBasicMaterial({
      color: axis.hex,
      depthTest,
      depthWrite: false,
      toneMapped: false,
    })
    const shaft = new Mesh(
      new CylinderGeometry(0.022, 0.022, 1, 14),
      material,
    )
    shaft.position.copy(axis.direction).multiplyScalar(0.5)
    shaft.quaternion.setFromUnitVectors(up, axis.direction)
    shaft.renderOrder = renderOrder
    gizmo.add(shaft)

    const head = new Mesh(
      new ConeGeometry(0.065, 0.2, 18),
      material.clone(),
    )
    head.position.copy(axis.direction)
    head.quaternion.setFromUnitVectors(up, axis.direction)
    head.renderOrder = renderOrder + 1
    gizmo.add(head)

    const label = createAxisLabel(axis.name, axis.color, depthTest)
    label.position.copy(axis.direction).multiplyScalar(1.28)
    label.renderOrder = renderOrder + 2
    gizmo.add(label)
  }

  return gizmo
}

// Small sphere + 3-axis crosshair marking a picked/typed tilt pivot point,
// so the user can see exactly where it sits in the model - drawn with
// depthTest off (always on top) since a pivot buried inside solid geometry
// would otherwise be invisible.
function createPivotMarker(armLength: number): Group {
  const marker = new Group()
  marker.name = 'pivot-marker'
  const color = 0xf472b6
  const sphereMaterial = new MeshBasicMaterial({
    color,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  })
  const sphere = new Mesh(
    new SphereGeometry(Math.max(armLength * 0.18, 1e-3), 16, 12),
    sphereMaterial,
  )
  sphere.renderOrder = 220
  marker.add(sphere)

  const lineMaterial = new LineBasicMaterial({
    color,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    opacity: 0.9,
    toneMapped: false,
  })
  const axisDirections = [
    new Vector3(1, 0, 0),
    new Vector3(0, 1, 0),
    new Vector3(0, 0, 1),
  ]
  for (const direction of axisDirections) {
    const positions = new Float32Array([
      -direction.x * armLength,
      -direction.y * armLength,
      -direction.z * armLength,
      direction.x * armLength,
      direction.y * armLength,
      direction.z * armLength,
    ])
    const geometry = new BufferGeometry()
    geometry.setAttribute(
      'position',
      new Float32BufferAttribute(positions, 3),
    )
    const line = new LineSegments(geometry, lineMaterial)
    line.renderOrder = 220
    marker.add(line)
  }
  return marker
}

function clearGroup(group: Group | undefined): void {
  if (!group) return
  for (const child of [...group.children]) {
    group.remove(child)
    disposeObject(child)
  }
}

function viewerMaterialStyle(
  assignment: MaterialAssignment | undefined,
  fallbackColor: number,
): ViewerMaterialStyle {
  if (!assignment) {
    return {
      color: new Color(fallbackColor),
      metalness: 0.12,
      roughness: 0.72,
    }
  }

  const base = findBaseMaterial(assignment.baseMaterialId)
  const surface = findSurfaceProperty(assignment.surfaceId)
  return {
    // Display color is independent from the optical material catalog.
    color: new Color(fallbackColor),
    metalness: base.category === 'Metal' ? 0.58 : 0.04,
    roughness: surface.roughness,
  }
}

function faceOverlayMaterial(
  style: ViewerMaterialStyle,
  opacity: number,
): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: style.color,
    metalness: style.metalness,
    roughness: style.roughness,
    // Material overlays follow CAD triangle normals so hard edges remain
    // crisp after ROI clipping instead of showing interpolated bands.
    flatShading: true,
    side: DoubleSide,
    transparent: opacity < 1,
    opacity,
    // ROI component/material layers are coplanar display overlays. Let the
    // underlying clipped CAD surface own the depth buffer; writing depth
    // here intermittently occludes the real B-rep edge lines rendered
    // afterwards and produces broken, noisy internal-line artifacts.
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
}

// Component geometry is baked with its local origin at `center` (the
// component's own bounding-box center), and a Group only ever rotates
// around its own local origin. So rotating around a different pivot P
// means solving for the position that reproduces
// worldPos = P + move + R*(originalWorld - P) given a fixed local vertex
// (originalWorld - center): position = P + move + R*(center - P).
// With no override (P = center) this reduces to `center + move`, i.e.
// unchanged from the previous center-only behavior.
function pivotAdjustedPosition(
  center: Vector3,
  pivot: Vector3,
  move: Vector3,
  rotation: Euler,
): Vector3 {
  const centerOffset = new Vector3()
    .subVectors(center, pivot)
    .applyEuler(rotation)
  return new Vector3().copy(pivot).add(move).add(centerOffset)
}

function resolveTransformPivot(
  rule: ComponentTransformRule,
  fallbackCenter: Vector3,
): Vector3 {
  return rule.pivot
    ? new Vector3(rule.pivot.x, rule.pivot.y, rule.pivot.z)
    : fallbackCenter
}

function applyComponentTransform(
  node: ComponentRenderNode,
  transformRules: ComponentTransformRule[],
): void {
  const rule = transformRules.find(
    (candidate) =>
      candidate.enabled &&
      candidate.componentId === node.component.component_id &&
      candidate.targetType === 'component',
  )
  if (!rule) {
    node.group.position.copy(node.center)
    node.group.rotation.set(0, 0, 0)
    return
  }

  const rotation = new Euler(
    MathUtils.degToRad(rule.tilt.x),
    MathUtils.degToRad(rule.tilt.y),
    MathUtils.degToRad(rule.tilt.z),
  )
  const pivot = resolveTransformPivot(rule, node.center)
  const move = new Vector3(rule.move.x, rule.move.y, rule.move.z)
  node.group.rotation.copy(rotation)
  node.group.position.copy(
    pivotAdjustedPosition(node.center, pivot, move, rotation),
  )
}

function createRoiPointTransform(
  runtime: ViewerRuntime,
  transformRules: ComponentTransformRule[],
): RoiComponentPointTransform | undefined {
  const matrices = new Map<number, Matrix4>()
  for (const rule of transformRules) {
    if (
      !rule.enabled ||
      rule.targetType !== 'component' ||
      matrices.has(rule.componentId)
    ) {
      continue
    }
    const node = runtime.nodes.get(rule.componentId)
    if (!node) continue
    const rotation = new Matrix4().makeRotationFromEuler(
      new Euler(
        MathUtils.degToRad(rule.tilt.x),
        MathUtils.degToRad(rule.tilt.y),
        MathUtils.degToRad(rule.tilt.z),
      ),
    )
    const pivot = resolveTransformPivot(rule, node.center)
    const matrix = new Matrix4()
      .makeTranslation(
        pivot.x + rule.move.x,
        pivot.y + rule.move.y,
        pivot.z + rule.move.z,
      )
      .multiply(rotation)
      .multiply(
        new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z),
      )
    matrices.set(rule.componentId, matrix)
  }
  if (matrices.size === 0) return undefined

  return (componentId, point) => {
    const matrix = matrices.get(componentId)
    if (!matrix) return point as [number, number, number]
    const elements = matrix.elements
    const x = point[0]
    const y = point[1]
    const z = point[2]
    return [
      elements[0] * x + elements[4] * y + elements[8] * z + elements[12],
      elements[1] * x + elements[5] * y + elements[9] * z + elements[13],
      elements[2] * x + elements[6] * y + elements[10] * z + elements[14],
    ]
  }
}

function fitCamera(
  runtime: ViewerRuntime,
  preset: ViewerCameraPreset,
): void {
  const fitRoot = runtime.roiPreviewRoot.visible
    ? runtime.roiPreviewRoot
    : runtime.modelRoot
  fitRoot.updateMatrixWorld(true)
  const bounds = new Box3().setFromObject(fitRoot)
  if (bounds.isEmpty()) return

  if (runtime.camera.isOrthographicCamera) {
    runtime.camera.zoom = 1
    runtime.camera.setParallel(false)
  }
  runtime.camera.fov = cameraFovForPreset(
    preset,
    runtime.camera.fov,
  )
  let direction = new Vector3(...ISO_CAMERA_AXES.direction)
  if (preset === 'Fit') {
    direction
      .subVectors(runtime.camera.position, runtime.controls.target)
      .normalize()
    if (direction.lengthSq() < 0.01) {
      direction.set(...ISO_CAMERA_AXES.direction)
    }
  } else if (preset === 'Iso') {
    runtime.camera.up.set(...ISO_CAMERA_AXES.up)
  } else if (preset === '-Iso') {
    direction.set(...REVERSE_ISO_CAMERA_AXES.direction)
    runtime.camera.up.set(...REVERSE_ISO_CAMERA_AXES.up)
  } else {
    const config = roiCameraPresetConfig[preset]
    direction.copy(config.direction)
    runtime.camera.up.copy(config.up)
  }

  const fitted = fitPerspectiveCameraToBounds(
    runtime.camera,
    bounds,
    runtime.camera.aspect,
    direction,
    runtime.camera.up,
    1.12,
  )
  runtime.controls.target.copy(fitted.target)
  runtime.controls.update()
}

// Rotates the camera's "up" vector around the current view axis (rather
// than orbiting around the target), i.e. rolls the horizon. Used while ROI
// box-drag is armed, where normal orbit is locked so a plain drag always
// draws the box - Shift/Alt+drag still needs some way to reorient.
function rollCamera(runtime: ViewerRuntime, angleRad: number): void {
  const viewAxis = new Vector3()
    .subVectors(runtime.camera.position, runtime.controls.target)
    .normalize()
  runtime.camera.up.applyAxisAngle(viewAxis, -angleRad).normalize()
  runtime.camera.lookAt(runtime.controls.target)
  runtime.controls.update()
}

// Free-orbits the PIP "Full View" camera around its fixed target - the PIP
// has no TrackballControls instance of its own (it shares the main canvas
// with the primary camera), so drags starting inside the PIP rect are
// routed here instead.
function orbitPipCamera(
  runtime: ViewerRuntime,
  dx: number,
  dy: number,
): void {
  if (!dx && !dy) return
  const camera = runtime.pipCamera
  const target = runtime.pipTarget
  const offset = new Vector3().subVectors(camera.position, target)
  const yawQuat = new Quaternion().setFromAxisAngle(
    camera.up.clone().normalize(),
    -dx * 0.008,
  )
  offset.applyQuaternion(yawQuat)
  camera.updateMatrixWorld()
  const rightAxis = new Vector3()
    .setFromMatrixColumn(camera.matrixWorld, 0)
    .normalize()
  if (rightAxis.lengthSq() > 1e-10) {
    const pitchQuat = new Quaternion().setFromAxisAngle(
      rightAxis,
      -dy * 0.008,
    )
    offset.applyQuaternion(pitchQuat)
    camera.up.applyQuaternion(pitchQuat).normalize()
  }
  camera.position.copy(target).add(offset)
  camera.lookAt(target)
}

function panPipCamera(
  runtime: ViewerRuntime,
  dx: number,
  dy: number,
): void {
  if (!dx && !dy) return
  const camera = runtime.pipCamera
  const viewportHeight = Math.max(
    runtime.pipViewportRect?.height ?? 160,
    1,
  )
  const distance = Math.max(
    camera.position.distanceTo(runtime.pipTarget),
    1e-6,
  )
  const worldUnitsPerPixel =
    (2 * distance * Math.tan(MathUtils.degToRad(camera.fov) / 2)) /
    viewportHeight
  camera.updateMatrixWorld(true)
  const right = new Vector3()
    .setFromMatrixColumn(camera.matrixWorld, 0)
    .normalize()
  const up = camera.up.clone().normalize()
  const translation = right
    .multiplyScalar(-dx * worldUnitsPerPixel)
    .addScaledVector(up, dy * worldUnitsPerPixel)
  camera.position.add(translation)
  runtime.pipTarget.add(translation)
  camera.lookAt(runtime.pipTarget)
}

function zoomPipCamera(
  runtime: ViewerRuntime,
  delta: number,
): void {
  if (!delta) return
  const camera = runtime.pipCamera
  const offset = new Vector3().subVectors(
    camera.position,
    runtime.pipTarget,
  )
  const zoomFactor = Math.exp(delta * 0.001)
  const minDistance = Math.max(runtime.originAxisBaseScale * 0.1, 1e-3)
  const maxDistance = runtime.originAxisBaseScale * 1000
  const nextDistance = MathUtils.clamp(
    offset.length() * zoomFactor,
    minDistance,
    maxDistance,
  )
  offset.setLength(nextDistance)
  camera.position.copy(runtime.pipTarget).add(offset)
  runtime.pipDistance = nextDistance
}

function fitPipCameraToBounds(
  runtime: ViewerRuntime,
  bounds: Box3,
  aspect: number,
): void {
  if (bounds.isEmpty()) return
  const camera = runtime.pipCamera
  const cameraOffsetDirection = new Vector3(
    ...ISO_CAMERA_AXES.direction,
  ).normalize()
  const requestedUp = new Vector3(...ISO_CAMERA_AXES.up).normalize()
  const fitted = fitPerspectiveCameraToBounds(
    camera,
    bounds,
    aspect,
    cameraOffsetDirection,
    requestedUp,
    1.1,
  )
  runtime.pipTarget.copy(fitted.target)
  runtime.pipDistance = fitted.distance
}

function applyRoiComponentVertexColors(
  geometry: BufferGeometry,
  scene: ScenePayload,
  colorOverrides: Record<number, string>,
): void {
  const componentIds = geometry.userData.componentIds as number[] | undefined
  const position = geometry.getAttribute('position')
  if (!componentIds || !position || componentIds.length * 3 !== position.count) {
    return
  }

  const colors = new Float32Array(position.count * 3)
  const componentColors = new Map<number, Color>()
  const componentIndices = new Map(
    scene.components.map((component, index) => [component.component_id, index]),
  )
  const components = new Map(
    scene.components.map((component) => [component.component_id, component]),
  )
  for (let triangleIndex = 0; triangleIndex < componentIds.length; triangleIndex += 1) {
    const componentId = componentIds[triangleIndex]
    let color = componentColors.get(componentId)
    if (!color) {
      const customColor = colorOverrides[componentId]
      const componentIndex = componentIndices.get(componentId) ?? -1
      const colorValue = customColor
        ? Number.parseInt(customColor.slice(1), 16)
        : resolveComponentColor(components.get(componentId), componentIndex)
      color = new Color(colorValue)
      componentColors.set(componentId, color)
    }
    for (let corner = 0; corner < 3; corner += 1) {
      const colorOffset = (triangleIndex * 3 + corner) * 3
      colors[colorOffset] = color.r
      colors[colorOffset + 1] = color.g
      colors[colorOffset + 2] = color.b
    }
  }
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3))
}

function restoreRoiSelectionCameraPose(
  runtime: ViewerRuntime,
): boolean {
  const pose = runtime.roiSelectionCameraPose
  if (!pose) return false

  runtime.camera.position.copy(pose.position)
  runtime.camera.up.copy(pose.up)
  runtime.camera.fov = pose.fov
  runtime.camera.near = pose.near
  runtime.camera.far = pose.far
  runtime.camera.updateProjectionMatrix()
  runtime.controls.target.copy(pose.target)
  runtime.controls.update()
  runtime.roiSelectionCameraPose = null
  runtime.roiSelectionPreset = null
  return true
}

function createComponentNode(
  scene: ScenePayload,
  component: SceneComponent,
  index: number,
): ComponentRenderNode {
  const bundle = createComponentGeometry(scene, component)
  const surfaceMaterial = new MeshStandardMaterial({
    color: resolveComponentColor(component, index),
    metalness: 0.12,
    roughness: 0.72,
    flatShading: false,
    side: DoubleSide,
    // The solid itself owns the real depth. Pushing each component backward
    // by a different polygon offset lets edges from internal bodies pass the
    // depth test and creates an unintended X-ray/overlay appearance.
    polygonOffset: false,
    polygonOffsetFactor: 0,
    polygonOffsetUnits: 0,
  })
  const surface = new Mesh(bundle.geometry, surfaceMaterial)
  surface.name = `component-surface-${component.component_id}`
  surface.userData.componentId = component.component_id
  surface.userData.sourceFaceIds = bundle.faceIds
  surface.renderOrder = index

  const featureSegments = scene.mesh.feature_edge_segments.filter(
    (segment) => segment.component_id === component.component_id,
  )
  const edgeGeometry =
    featureSegments.length > 0
      ? createFeatureEdgeGeometry(featureSegments, bundle.center)
      : new EdgesGeometry(bundle.geometry, 24)
  const edges = new LineSegments(
    edgeGeometry,
    new LineBasicMaterial({
      color: surfaceEdgeColor,
      transparent: true,
      opacity: 0.72,
      depthTest: true,
      depthWrite: false,
    }),
  )
  edges.name = `component-edges-${component.component_id}`
  edges.renderOrder = 100 + index
  const hiddenEdges = new LineSegments(
    edgeGeometry,
    new LineBasicMaterial({
      color: 0x8aa4b8,
      transparent: true,
      opacity: 0.16,
      depthTest: false,
      depthWrite: false,
    }),
  )
  hiddenEdges.name = `component-hidden-edges-${component.component_id}`
  hiddenEdges.renderOrder = 80 + index
  hiddenEdges.visible = false
  const wireframeFill = new Mesh(
    bundle.geometry,
    new MeshBasicMaterial({
      color: 0x263b4d,
      transparent: true,
      opacity: wireframeSurfaceOpacity,
      side: DoubleSide,
      depthTest: true,
      depthWrite: true,
      toneMapped: false,
    }),
  )
  wireframeFill.name = `component-wirefill-${component.component_id}`
  wireframeFill.renderOrder = index
  wireframeFill.visible = false

  const emitterOverlayRoot = new Group()
  const materialOverlayRoot = new Group()
  const roiOverlayRoot = new Group()
  const selectionOverlayRoot = new Group()
  const transformOverlayRoot = new Group()
  const group = new Group()
  group.name = `component-${component.component_id}`
  group.position.copy(bundle.center)
  group.add(
    surface,
    wireframeFill,
    hiddenEdges,
    edges,
    emitterOverlayRoot,
    materialOverlayRoot,
    roiOverlayRoot,
    selectionOverlayRoot,
    transformOverlayRoot,
  )

  return {
    center: bundle.center,
    component,
    depthPriority: index,
    edges,
    emitterOverlayRoot,
    group,
    hiddenEdges,
    materialOverlayRoot,
    roiOverlayRoot,
    selectionOverlayRoot,
    surface,
    transformOverlayRoot,
    wireframeFill,
  }
}

export function ThreeViewerCanvas({
  scene,
  cadModelVisible = true,
  axisScalePercent,
  surfaceTransparencyPercent,
  cameraPreset,
  cameraRequestId,
  renderMode,
  roiBoxSelectionArmed,
  roiFaceIds,
  roiScopes,
  rayTraceResult,
  highlightedRayTraceResult,
  editingComponentId,
  editingComponentMode,
  onRoiBoxSelection,
  onCameraFrameChange,
  onCameraPresetChange,
  onComponentContextMenu,
  onRayObjectContextMenu,
  onStatusMessage,
}: ThreeViewerCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const runtimeRef = useRef<ViewerRuntime | null>(null)
  const roiBoxSelectionArmedRef = useRef(roiBoxSelectionArmed)
  const blockerReferenceSurfaceRef = useRef<(BlockerDrawingSurface & { groupId: string }) | null>(null)
  const blockerAreaSelectionIdRef = useRef<string | null>(null)
  const emitterFaceSelectionArmedRef = useRef(false)
  const emitterSelectionTargetRef = useRef<'surface' | 'body'>('surface')
  const materialFacePickArmedRef = useRef(false)
  const pivotPickArmedRef = useRef(false)
  const datumFacePickArmedRef = useRef(false)
  const selectedFaceIdsRef = useRef<number[]>([])
  const selectedComponentIdsRef = useRef<number[]>([])
  const roiFaceIdsRef = useRef<number[]>(roiFaceIds)
  const roiScopesRef = useRef<RoiScope[]>(roiScopes)
  const emittersRef = useRef<EmitterSpec[]>([])
  const onRoiBoxSelectionRef = useRef(onRoiBoxSelection)
  const onCameraFrameChangeRef = useRef(onCameraFrameChange)
  const onCameraPresetChangeRef = useRef(onCameraPresetChange)
  const onComponentContextMenuRef = useRef(onComponentContextMenu)
  const editingComponentIdRef = useRef(editingComponentId)
  const onRayObjectContextMenuRef = useRef(onRayObjectContextMenu)
  const boxDragRef = useRef<ViewerBoxDrag | null>(null)
  const fullViewCameraSyncRef = useRef(false)
  const fullViewSyncBaseMainDistanceRef = useRef<number | null>(null)
  const fullViewSyncBasePipDistanceRef = useRef<number | null>(null)
  const [rendererError, setRendererError] = useState('')
  const [boxDrag, setBoxDrag] = useState<ViewerBoxDrag | null>(null)
  const [fullViewCameraSync, setFullViewCameraSync] = useState(false)
  const [viewerViewport, setViewerViewport] = useState<FullViewPipSize>({ width: 1, height: 1 })
  const [fullViewPipSize, setFullViewPipSize] = useState<FullViewPipSize | null>(null)
  const fullViewPipSizeRef = useRef(fullViewPipSize)
  const changeFullViewPipSize = (size: FullViewPipSize | null) => {
    fullViewPipSizeRef.current = size
    setFullViewPipSize(size)
    const runtime = runtimeRef.current
    if (runtime) runtime.pipLastRenderTime = 0
  }
  const [sectionView, setSectionView] = useState<ViewerSectionState>({
    axis: 'z',
    enabled: false,
    offsetRatio: 0,
    reverse: false,
  })
  const sectionViewRef = useRef(sectionView)
  sectionViewRef.current = sectionView
  const sectionBoundsRef = useRef<Box3 | null>(null)
  const [sectionAxisRangeMm, setSectionAxisRangeMm] =
    useState<ViewerSectionAxisRange | null>(null)
  const sectionClippingPlaneRef = useRef(new Plane())
  const sectionSliderFrameRef = useRef<number | null>(null)
  const sectionSliderValueRef = useRef(0)
  const sectionCapRequestRef = useRef<AbortController | null>(null)
  const toggleSectionViewRef = useRef<() => void>(() => undefined)
  const selectedComponentIds = useWorkspaceStore(
    workspaceSelectors.selectedComponentIds,
  )
  const selectedFaceIds = useWorkspaceStore(
    workspaceSelectors.selectedFaceIds,
  )
  const selectionKind = useWorkspaceStore(workspaceSelectors.selectionKind)
  const emitterFaceSelectionArmed = useWorkspaceStore(
    workspaceSelectors.emitterFaceSelectionArmed,
  )
  const emitterSelectionTarget = useWorkspaceStore(
    workspaceSelectors.emitterSelectionTarget,
  )
  const materialFacePickArmed = useWorkspaceStore(
    workspaceSelectors.materialFacePickArmed,
  )
  const pivotPickArmed = useWorkspaceStore(
    workspaceSelectors.pivotPickArmed,
  )
  const datumFacePickArmed = useWorkspaceStore(
    workspaceSelectors.datumFacePickArmed,
  )
  const pivotPreviewPoint = useWorkspaceStore(
    workspaceSelectors.pivotPreviewPoint,
  )
  const hiddenComponentIds = useWorkspaceStore(
    workspaceSelectors.hiddenComponentIds,
  )
  const deletedComponentIds = useWorkspaceStore(
    workspaceSelectors.deletedComponentIds,
  )
  const rayPathDisplayFilters = useWorkspaceStore(
    workspaceSelectors.rayPathDisplayFilters,
  )
  const rayPathDisplayLimit = useWorkspaceStore(
    workspaceSelectors.rayPathDisplayLimit,
  )
  const receiverHeatmap3dMode = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dMode,
  )
  const receiverHeatmap3dOpacity = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dOpacity,
  )
  const receiverHeatmap3dScaleMode = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dScaleMode,
  )
  const receiverHeatmap3dCustomMinNit = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dCustomMinNit,
  )
  const receiverHeatmap3dCustomMaxNit = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dCustomMaxNit,
  )
  const receiverHeatmap3dInterpolation = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dInterpolation,
  )
  const receiverHeatmap3dBasis = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dBasis,
  )
  const receiverHeatmap3dColorMode = useWorkspaceStore(
    workspaceSelectors.receiverHeatmap3dColorMode,
  )
  const highlightedRayPathSelection = useWorkspaceStore(
    workspaceSelectors.highlightedRayPathSelection,
  )
  const materialAssignments = useWorkspaceStore(
    workspaceSelectors.materialAssignments,
  )
  const componentColorOverrides = useWorkspaceStore(
    workspaceSelectors.componentColorOverrides,
  )
  const componentColorOverridesRef = useRef(componentColorOverrides)
  const faceColorOverrides = useWorkspaceStore(workspaceSelectors.faceColorOverrides)
  const faceDisplayColors = useMemo(() => resolveFaceDisplayColors(scene, faceColorOverrides), [scene, faceColorOverrides])
  componentColorOverridesRef.current = componentColorOverrides
  const transformRules = useWorkspaceStore(
    workspaceSelectors.transformRules,
  )
  const transformRulesRef = useRef(transformRules)
  transformRulesRef.current = transformRules
  const emitters = useWorkspaceStore(workspaceSelectors.emitters)
  const receivers = useWorkspaceStore(workspaceSelectors.receivers)
  const placementPreviewEmitter = useWorkspaceStore(
    workspaceSelectors.placementPreviewEmitter,
  )
  const placementPreviewReceiver = useWorkspaceStore(
    workspaceSelectors.placementPreviewReceiver,
  )
  const actions = useWorkspaceStore(workspaceSelectors.actions)
  const leakPreviewPoints = useLeakPreviewStore((state) => state.points)
  const leakGroupSelection = useLeakPreviewStore(state => state.groupDragSelection)
  const observerCameraRequest = useLeakPreviewStore(state => state.cameraViewRequest)
  const previousObserverCamera = useRef<ReturnType<typeof captureObserverCamera> | null>(null)
  const leakPreviewResult = useLeakPreviewStore((state) => state.result)
  const leakObserverSummary = useMemo(() => leakPreviewResult ? observerProbeSummary(leakPreviewResult) : null, [leakPreviewResult])
  const rawLeakCandidates = useLeakPreviewStore(state => state.candidates)
  const leakDisplayFilter = useLeakPreviewStore(state => state.displayFilter)
  const leakDisplay = useMemo(() => filterLeakDisplay(leakPreviewPoints, rawLeakCandidates, leakObserverSummary, leakDisplayFilter),
    [leakPreviewPoints, rawLeakCandidates, leakObserverSummary, leakDisplayFilter])
  const pointViewMode = useLeakPreviewStore(state => state.pointViewMode)
  const leakHighlight = useLeakPreviewStore(state => state.highlight)
  const selectedPointView = useLeakPreviewStore(state => state.selectedPointView)
  const [trackedLeakView, setTrackedLeakView] = useState<{ summary: typeof leakObserverSummary; index: number } | null>(null)
  const viewTracker = useRef({ mode: pointViewMode, summary: leakObserverSummary, index: -1 })
  const viewIndex = trackedLeakView?.summary === leakObserverSummary ? trackedLeakView.index : -1
  if (viewTracker.current.summary !== leakObserverSummary || viewTracker.current.mode !== pointViewMode) {
    viewTracker.current.index = -2
  }
  viewTracker.current.mode = pointViewMode
  viewTracker.current.summary = leakObserverSummary
  const currentLeakView = leakObserverSummary?.views[viewIndex]
  useEffect(() => {
    leakPreviewStore.setState({ currentPointView: pointViewMode === 'current' && currentLeakView
      ? [currentLeakView.horizontal_deg, currentLeakView.vertical_deg] : null })
  }, [pointViewMode, currentLeakView])
  const fixedLeakView = pointViewMode === 'current' ? (currentLeakView ? [currentLeakView.horizontal_deg, currentLeakView.vertical_deg] : null)
    : selectedPointView ? [selectedPointView.horizontal, selectedPointView.vertical] : null
  const filteredLeakPreviewPoints = useMemo(() => {
    const points = leakPreviewPointsInRoi(verifiedLeakPreviewSurfacePoints(leakDisplay.points, leakObserverSummary), roiScopes)
    if (pointViewMode === 'all') return points
    return points.filter(point => point.observerAngles && fixedLeakView &&
      point.observerAngles[0] === fixedLeakView[0] && point.observerAngles[1] === fixedLeakView[1])
  }, [leakDisplay.points, leakObserverSummary, roiScopes, pointViewMode, fixedLeakView?.[0], fixedLeakView?.[1]])
  const leakPreviewCandidates = leakDisplay.candidates
  const leakPreviewSourceMode = useLeakPreviewStore((state) => state.sourceMode)
  const leakPreviewSourceComponentIds = useLeakPreviewStore(
    (state) => state.sourceComponentIds,
  )
  const leakPreviewVisualizationVisible = useLeakPreviewStore(
    (state) => state.visualizationVisible,
  )
  const selectedLeakCandidateId = useLeakPreviewStore(
    (state) => state.selectedCandidateId,
  )
  const selectedLeakGroupIds = useLeakPreviewStore(state => state.selectedGroupCandidateIds)
  const selectedObservation = useLeakPreviewStore(state => state.selectedObservation)
  const observationIndex = useMemo(() => createObserverObservationIndex(leakDisplay.points, leakObserverSummary), [leakDisplay.points, leakObserverSummary])
  const markerGroupingDistance = useMemo(() =>
    Math.max(3, Math.min(15, Math.max(...getLeakPreviewBounds(scene, transformRules).size, 1) * .01)),
  [scene, transformRules])
  const visibleLeakPreviewPoints = useMemo(() => groupObserverMarkers(
    filteredLeakPreviewPoints, observationIndex, markerGroupingDistance, selectedLeakCandidateId, selectedObservation,
    leakHighlight?.kind === 'observer' ? [leakHighlight.horizontal, leakHighlight.vertical] : undefined,
  ), [filteredLeakPreviewPoints, observationIndex, markerGroupingDistance, selectedLeakCandidateId, selectedObservation, leakHighlight])
  const selectedLeakObservation = useMemo(() => resolveDisplayedObserverPoint(
    leakPreviewCandidates.find(candidate => candidate.id === selectedLeakCandidateId), selectedObservation,
    filteredLeakPreviewPoints, leakObserverSummary, observationIndex, pointViewMode === 'all' ? undefined : fixedLeakView),
  [leakPreviewCandidates, selectedLeakCandidateId, selectedObservation, filteredLeakPreviewPoints, leakObserverSummary,
    observationIndex, pointViewMode, fixedLeakView?.[0], fixedLeakView?.[1]])
  const leakPreviewIgnoreAreas = useLeakPreviewStore((state) => state.ignoreAreas)
  const leakPreviewBlockers = useLeakPreviewStore((state) => state.blockers)
  const leakPreviewRunSignature = useLeakPreviewStore(state => state.runSignature)
  const staleBlockerPaths = useMemo(() => previewBlockersChanged(leakPreviewRunSignature, leakPreviewBlockers),
    [leakPreviewRunSignature, leakPreviewBlockers])
  const selectedBlocker = useLeakPreviewStore((state) => state.selectedBlocker)
  const leakPreviewIgnoreAreasVisible = useLeakPreviewStore((state) => state.ignoreAreasVisible)
  const leakPreviewBlockersVisible = useLeakPreviewStore((state) => state.blockersVisible)
  const blockerAreaSelectionId = useLeakPreviewStore((state) => state.blockerAreaSelectionId)
  const surfaceOpacity = surfaceOpacityFromTransparency(
    surfaceTransparencyPercent,
  )

  useEffect(() => {
    leakPreviewStore.getState().ensureScene(scene.metadata.scene_token)
  }, [scene.metadata.scene_token])

  toggleSectionViewRef.current = () => {
    const runtime = runtimeRef.current
    if (!runtime) return
    setSectionView((current) => {
      if (current.enabled) {
        onStatusMessage('Section view · OFF')
        return { ...current, enabled: false }
      }
      onStatusMessage('Section view · ON · H to close')
      return {
        ...current,
        enabled: true,
        offsetRatio: 0,
        reverse: false,
      }
    })
  }

  useEffect(() => {
    emitterFaceSelectionArmedRef.current = emitterFaceSelectionArmed
  }, [emitterFaceSelectionArmed])

  useEffect(() => {
    emitterSelectionTargetRef.current = emitterSelectionTarget
  }, [emitterSelectionTarget])

  useEffect(() => {
    materialFacePickArmedRef.current = materialFacePickArmed
  }, [materialFacePickArmed])

  useEffect(() => {
    pivotPickArmedRef.current = pivotPickArmed
  }, [pivotPickArmed])

  useEffect(() => {
    datumFacePickArmedRef.current = datumFacePickArmed
  }, [datumFacePickArmed])

  useEffect(() => {
    selectedFaceIdsRef.current = selectedFaceIds
  }, [selectedFaceIds])

  useEffect(() => {
    selectedComponentIdsRef.current = selectedComponentIds
  }, [selectedComponentIds])

  useEffect(() => {
    roiFaceIdsRef.current = roiFaceIds
  }, [roiFaceIds])

  useEffect(() => {
    roiScopesRef.current = roiScopes
  }, [roiScopes])

  useEffect(() => {
    emittersRef.current = emitters
  }, [emitters])

  useEffect(() => {
    roiBoxSelectionArmedRef.current = roiBoxSelectionArmed
  }, [roiBoxSelectionArmed])

  useEffect(() => {
    blockerReferenceSurfaceRef.current = null
    blockerAreaSelectionIdRef.current = blockerAreaSelectionId
  }, [blockerAreaSelectionId])

  useEffect(() => {
    onRoiBoxSelectionRef.current = onRoiBoxSelection
  }, [onRoiBoxSelection])

  useEffect(() => {
    onCameraFrameChangeRef.current = onCameraFrameChange
  }, [onCameraFrameChange])

  useEffect(() => {
    onCameraPresetChangeRef.current = onCameraPresetChange
  }, [onCameraPresetChange])

  useEffect(() => {
    onComponentContextMenuRef.current = onComponentContextMenu
  }, [onComponentContextMenu])

  useEffect(() => { editingComponentIdRef.current = editingComponentId }, [editingComponentId])

  useEffect(() => {
    onRayObjectContextMenuRef.current = onRayObjectContextMenu
  }, [onRayObjectContextMenu])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    let renderer: WebGLRenderer
    try {
      renderer = new WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
        stencil: true,
      })
    } catch {
      setRendererError(
        'WebGL 초기화에 실패했습니다. 그래픽 가속 설정을 확인하세요.',
      )
      return
    }

    setRendererError('')
    const nativePixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    renderer.setPixelRatio(nativePixelRatio)
    renderer.outputColorSpace = SRGBColorSpace
    renderer.toneMapping = ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.05
    renderer.setClearColor(0x000000, 0)
    renderer.autoClear = false
    renderer.localClippingEnabled = true

    const threeScene = new Scene()
    const orientationScene = new Scene()
    const orientationCamera = new OrthographicCamera(
      -1.45,
      1.45,
      1.45,
      -1.45,
      0.1,
      10,
    )
    orientationScene.add(createOrientationGizmo())
    const camera = new ObserverViewCamera(
      DEFAULT_CAMERA_FOV_DEGREES,
      1,
      0.01,
      100000,
    )
    camera.up.set(0, 0, 1)
    // Fixed-angle camera for the "Full View" picture-in-picture inset shown
    // in the corner while an ROI is active - independent of the main
    // camera so the PIP always frames the whole model, not the ROI.
    const pipCamera = new PerspectiveCamera(45, 1, 0.01, 100000)
    pipCamera.up.set(0, 0, 1)
    const pipRenderTarget = new WebGLRenderTarget(220, 160)
    const pipCompositeScene = new Scene()
    const pipCompositeCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 2)
    pipCompositeCamera.position.z = 1
    pipCompositeScene.add(
      new Mesh(
        new PlaneGeometry(2, 2),
        new MeshBasicMaterial({
          map: pipRenderTarget.texture,
          // The render target is cleared with alpha=0. Without transparent
          // compositing those pixels become opaque black, hiding black CAD
          // components and making a correctly fitted model look cropped.
          transparent: true,
          opacity: 1,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        }),
      ),
    )
    const controls = new ViewerTrackballControls(camera, canvas)
    controls.staticMoving = true
    controls.rotateSpeed = 2.3
    // Reverse Three.js' default wheel direction to match the requested CAD
    // navigation convention (front-to-back = zoom in).
    controls.zoomSpeed = -1.2
    controls.mouseButtons = {
      LEFT: MOUSE.ROTATE,
      MIDDLE: MOUSE.DOLLY,
      RIGHT: MOUSE.PAN,
    }

    const modelRoot = new Group()
    const leakPreviewRoot = new Group()
    leakPreviewRoot.name = 'whole-set-leak-preview-root'
    const blockerRoot = new Group()
    blockerRoot.name = 'preview-blocker-root'
    const blockerSectionRoot = new Group()
    blockerSectionRoot.name = 'preview-blocker-section-root'
    const placementRoot = new Group()
    placementRoot.name = 'ray-tracing-placement-root'
    const rayPathRoot = new Group()
    rayPathRoot.name = 'ray-path-overlay-root'
    const receiverHeatmapRoot = new Group()
    receiverHeatmapRoot.name = 'receiver-heatmap-3d-root'
    const sectionRoot = new Group()
    sectionRoot.name = 'viewer-section-plane-root'
    const roiPreviewRoot = new Group()
    roiPreviewRoot.name = 'roi-preview-root'
    roiPreviewRoot.visible = false
    const roiSelectionRoot = new Group()
    roiSelectionRoot.name = 'roi-selection-overlay-root'
    roiSelectionRoot.visible = false
    const roiBoundsMarker = new Group()
    roiBoundsMarker.name = 'roi-bounds-marker-root'
    roiBoundsMarker.visible = false
    const pivotMarkerRoot = new Group()
    pivotMarkerRoot.name = 'pivot-marker-root'
    pivotMarkerRoot.visible = false
    threeScene.add(
      modelRoot,
      leakPreviewRoot,
      blockerRoot,
      blockerSectionRoot,
      roiPreviewRoot,
      roiSelectionRoot,
      roiBoundsMarker,
      pivotMarkerRoot,
      placementRoot,
      receiverHeatmapRoot,
      rayPathRoot,
      sectionRoot,
    )
    threeScene.add(new HemisphereLight(0xe7f5ff, 0x182337, 2.5))
    const keyLight = new DirectionalLight(0xffffff, 3.2)
    keyLight.position.set(1.5, -2.2, 3.4)
    threeScene.add(keyLight)
    const fillLight = new DirectionalLight(0x7dd3fc, 1.25)
    fillLight.position.set(-2, 1, 0.8)
    threeScene.add(fillLight)

    const bounds = getSceneBounds(scene)
    const maxDimension = Math.max(
      bounds.size.x,
      bounds.size.y,
      bounds.size.z,
      1,
    )
    const originAxisBaseScale = maxDimension * 0.1
    const globalOriginAxes = createOrientationGizmo(true)
    globalOriginAxes.name = 'global-origin-coordinate-axes'
    globalOriginAxes.position.set(0, 0, 0)
    globalOriginAxes.scale.setScalar(originAxisBaseScale)
    threeScene.add(globalOriginAxes)
    const nodes = new Map<number, ComponentRenderNode>()
    scene.components.forEach((component, index) => {
      const node = createComponentNode(scene, component, index)
      nodes.set(component.component_id, node)
      modelRoot.add(node.group)
    })

    const runtime: ViewerRuntime = {
      leakMarkerOcclusion: new LeakMarkerOcclusion(),
      axisScalePercent: 50,
      camera,
      controls,
      leakPreviewRoot,
      blockerRoot,
      blockerSectionRoot,
      globalOriginAxes,
      modelRoot,
      nodes,
      originAxisBaseScale,
      pipCamera,
      pipCompositeCamera,
      pipCompositeScene,
      pipDistance: 0,
      pipLastRenderTime: 0,
      pipRenderTarget,
      pipTarget: new Vector3(),
      pipUserAdjusted: false,
      pipViewportRect: null,
      pivotMarkerRoot,
      placementRoot,
      rayPathRoot,
      receiverHeatmapRoot,
      raycaster: new Raycaster(),
      renderer,
      restoreRenderQuality: null,
      roiBoundsMarker,
      roiSelectionCameraPose: null,
      roiSelectionPreset: null,
      roiSelectionRoot,
      roiPreviewKey: '',
      roiPreviewRoot,
      sectionRoot,
      scene: threeScene,
    }
    runtimeRef.current = runtime

    let viewportWidth = 1
    let viewportHeight = 1
    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const width = Math.max(Math.floor(rect.width), 1)
      const height = Math.max(Math.floor(rect.height), 1)
      viewportWidth = width
      viewportHeight = height
      setViewerViewport((current) => current.width === width && current.height === height ? current : { width, height })
      runtime.pipLastRenderTime = 0
      renderer.setSize(width, height, false)
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      controls.handleResize()
    }
    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(canvas)
    resize()
    fitCamera(runtime, 'Iso')
    onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))

    const emitCameraFrame = () => {
      onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))
    }

    let animationFrame = 0
    const largeScene = scene.metadata.face_count >= 2_000_000
    const largeSceneFrameInterval =
      scene.metadata.face_count >= 5_000_000
        ? 100
        : scene.metadata.face_count >= 2_000_000
          ? 50
          : 0
    const interactiveFrameInterval =
      scene.metadata.face_count >= 5_000_000 ? 24 : 0
    const interactivePixelRatio =
      scene.metadata.face_count >= 5_000_000
        ? Math.min(nativePixelRatio, 0.75)
        : Math.min(nativePixelRatio, 1)
    let controlsInteracting = false
    const interactionVisibility = new Map<
      number,
      { edges: boolean; hiddenEdges: boolean; selection: boolean }
    >()
    const handleControlsStart = () => {
      if (controlsInteracting) return
      controlsInteracting = true
      lastMainFrameTime = -Infinity
      if (!largeScene) return

      renderer.setPixelRatio(interactivePixelRatio)
      resize()
      interactionVisibility.clear()
      for (const [componentId, node] of runtime.nodes) {
        interactionVisibility.set(componentId, {
          edges: node.edges.visible,
          hiddenEdges: node.hiddenEdges.visible,
          selection: node.selectionOverlayRoot.visible,
        })
        // Dense B-rep edge and selection-overlay passes are restored as soon
        // as the camera stops. Omitting them only while dragging/wheeling
        // keeps large CAD navigation responsive without changing CAD data.
        node.edges.visible = false
        node.hiddenEdges.visible = false
        node.selectionOverlayRoot.visible = false
      }
    }
    const restoreRenderQuality = () => {
      if (largeScene) {
        renderer.setPixelRatio(nativePixelRatio)
        resize()
        for (const [componentId, visibility] of interactionVisibility) {
          const node = runtime.nodes.get(componentId)
          if (!node) continue
          node.edges.visible = visibility.edges
          node.hiddenEdges.visible = visibility.hiddenEdges
          node.selectionOverlayRoot.visible = visibility.selection
        }
        interactionVisibility.clear()
      }
      controlsInteracting = false
      runtime.sectionRoot.visible = sectionViewRef.current.enabled
      lastMainFrameTime = -Infinity
    }
    runtime.restoreRenderQuality = restoreRenderQuality
    const handleControlsEnd = () => {
      restoreRenderQuality()
      if (
        runtime.roiPreviewRoot.visible &&
        fullViewCameraSyncRef.current
      ) {
        runtime.pipLastRenderTime = 0
      }
      emitCameraFrame()
    }
    controls.addEventListener('start', handleControlsStart)
    controls.addEventListener('end', handleControlsEnd)

    let lastMainFrameTime = -Infinity
    const animate = (frameTime = 0) => {
      controls.update()
      const frameInterval = controlsInteracting
        ? interactiveFrameInterval
        : runtime.roiPreviewRoot.visible
          ? largeScene
            ? 66
            : 33
          : largeSceneFrameInterval
      if (
        frameInterval > 0 &&
        frameTime - lastMainFrameTime < frameInterval
      ) {
        animationFrame = window.requestAnimationFrame(animate)
        return
      }
      lastMainFrameTime = frameTime
      renderer.setScissorTest(false)
      renderer.setViewport(0, 0, viewportWidth, viewportHeight)
      renderer.clear()
      renderer.render(threeScene, camera)
      if (runtime.leakMarkerOcclusion.markers.children.length > 0) {
        const workspace = workspaceStore.getState()
        const unavailable = new Set([...workspace.excludedComponentIds, ...workspace.deletedComponentIds])
        const occluders: Mesh[] = [...runtime.nodes].flatMap(([id, node]) => unavailable.has(id) ? [] : [node.surface])
        runtime.leakMarkerOcclusion.blockers.traverse(object => {
          if (object instanceof Mesh) occluders.push(object)
        })
        runtime.leakMarkerOcclusion.sync(occluders)
        runtime.leakMarkerOcclusion.render(renderer, camera)
      }

      const gizmoSize = Math.max(
        44,
        Math.min(
          Math.round(168 * (runtime.axisScalePercent / 50)),
          Math.floor(viewportWidth * 0.5),
          Math.floor(viewportHeight * 0.5),
        ),
      )
      const gizmoX = 14
      const gizmoY = 46
      const cameraDirection = orientationCamera.position
        .subVectors(camera.position, controls.target)
        .normalize()
        .multiplyScalar(3)
      const tracker = viewTracker.current
      if (tracker.mode === 'current') {
        const summary = tracker.summary
        const minimumDot = Math.cos(Math.min(90, Math.max(.1, (summary?.settings.step_deg ?? 1) * .75)) * Math.PI / 180)
        let bestDot = minimumDot
        let index = -1
        summary?.views.forEach((view, candidateIndex) => {
          const [x, y, z] = view.direction
          const dot = (x * cameraDirection.x + y * cameraDirection.y + z * cameraDirection.z) / 3
          if (dot >= bestDot) { bestDot = dot; index = candidateIndex }
        })
        if (tracker.index !== index) {
          tracker.index = index
          setTrackedLeakView({ summary, index })
        }
      }
      orientationCamera.position.copy(cameraDirection)
      orientationCamera.up.copy(camera.up).normalize()
      orientationCamera.lookAt(0, 0, 0)
      orientationCamera.updateMatrixWorld()

      renderer.clearDepth()
      renderer.setViewport(gizmoX, gizmoY, gizmoSize, gizmoSize)
      renderer.setScissor(gizmoX, gizmoY, gizmoSize, gizmoSize)
      renderer.setScissorTest(true)
      renderer.render(orientationScene, orientationCamera)
      renderer.setScissorTest(false)

      if (runtime.roiPreviewRoot.visible) {
        const pipRect = fullViewPipRect({ width: viewportWidth, height: viewportHeight }, fullViewPipSizeRef.current)
        if (pipRect) {
          const { width: pipWidth, height: pipHeight, x: pipX } = pipRect
          const pipY = viewportHeight - pipRect.y - pipHeight
          runtime.pipViewportRect = pipRect

          pipCamera.aspect = pipWidth / pipHeight
          if (!runtime.pipUserAdjusted) {
            // Full View must always frame the imported CAD itself. Runtime
            // object bounds can be distorted by temporary ROI/selection/
            // transform overlays, producing a close-up of one corner.
            const fullBounds = new Box3().setFromCenterAndSize(
              bounds.center,
              bounds.size,
            )
            if (!fullBounds.isEmpty()) {
              fitPipCameraToBounds(
                runtime,
                fullBounds,
                pipCamera.aspect,
              )
            }
          }
          if (fullViewCameraSyncRef.current) {
            const mainOffset = new Vector3().subVectors(
              camera.position,
              controls.target,
            )
            const mainDistance = Math.max(mainOffset.length(), 1e-6)
            if (fullViewSyncBaseMainDistanceRef.current === null) {
              fullViewSyncBaseMainDistanceRef.current = mainDistance
              fullViewSyncBasePipDistanceRef.current = runtime.pipDistance
            }
            const baseMainDistance = Math.max(
              fullViewSyncBaseMainDistanceRef.current,
              1e-6,
            )
            const basePipDistance = Math.max(
              fullViewSyncBasePipDistanceRef.current ?? runtime.pipDistance,
              1e-6,
            )
            runtime.pipDistance = MathUtils.clamp(
              basePipDistance * (mainDistance / baseMainDistance),
              Math.max(runtime.originAxisBaseScale * 0.1, 1e-3),
              runtime.originAxisBaseScale * 1000,
            )
            pipCamera.position
              .copy(runtime.pipTarget)
              .addScaledVector(
                mainOffset.normalize(),
                runtime.pipDistance,
              )
            pipCamera.up.copy(camera.up).normalize()
            pipCamera.lookAt(runtime.pipTarget)
          }
          pipCamera.near = Math.max(runtime.pipDistance / 1000, 0.01)
          pipCamera.far = Math.max(runtime.pipDistance * 20, 1000)
          pipCamera.updateProjectionMatrix()

          if (
            !controlsInteracting &&
            runtime.pipLastRenderTime === 0
          ) {
            if (
              runtime.pipRenderTarget.width !== pipWidth ||
              runtime.pipRenderTarget.height !== pipHeight
            ) {
              runtime.pipRenderTarget.setSize(pipWidth, pipHeight)
            }
            runtime.modelRoot.visible = true
            runtime.roiPreviewRoot.visible = false
            runtime.roiBoundsMarker.visible = true
            renderer.setRenderTarget(runtime.pipRenderTarget)
            renderer.setScissorTest(false)
            renderer.setViewport(0, 0, pipWidth, pipHeight)
            renderer.clear()
            renderer.render(threeScene, pipCamera)
            runtime.leakMarkerOcclusion.render(renderer, pipCamera)
            renderer.setRenderTarget(null)
            runtime.modelRoot.visible = false
            runtime.roiPreviewRoot.visible = true
            runtime.roiBoundsMarker.visible = false
            runtime.pipLastRenderTime = frameTime
          }

          renderer.setScissorTest(true)
          renderer.setScissor(pipX, pipY, pipWidth, pipHeight)
          renderer.setViewport(pipX, pipY, pipWidth, pipHeight)
          renderer.clear(true, true, false)
          renderer.render(
            runtime.pipCompositeScene,
            runtime.pipCompositeCamera,
          )
          renderer.setScissorTest(false)
        } else {
          runtime.pipViewportRect = null
        }
      } else {
        runtime.pipViewportRect = null
      }

      animationFrame = window.requestAnimationFrame(animate)
    }
    animationFrame = window.requestAnimationFrame(animate)

    const canvasPoint = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      return {
        x: Math.min(
          Math.max(event.clientX - rect.left, 0),
          Math.max(rect.width, 1),
        ),
        y: Math.min(
          Math.max(event.clientY - rect.top, 0),
          Math.max(rect.height, 1),
        ),
      }
    }
    const resolveBoxSelection = (
      selection: ViewerBoxDrag,
    ): RoiBoxSelectionResult | null => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return null
      const minX = Math.min(selection.startX, selection.currentX)
      const maxX = Math.max(selection.startX, selection.currentX)
      const minY = Math.min(selection.startY, selection.currentY)
      const maxY = Math.max(selection.startY, selection.currentY)
      const viewDirection = camera.getWorldDirection(new Vector3())
      const projectionPlane = new Plane().setFromNormalAndCoplanarPoint(
        viewDirection,
        controls.target,
      )
      const boxRaycaster = new Raycaster()
      const points: Vector3[] = []

      for (const [x, y] of [
        [minX, minY],
        [maxX, minY],
        [maxX, maxY],
        [minX, maxY],
      ]) {
        const pointer = new Vector2(
          (x / rect.width) * 2 - 1,
          -(y / rect.height) * 2 + 1,
        )
        boxRaycaster.setFromCamera(pointer, camera)
        const point = boxRaycaster.ray.intersectPlane(
          projectionPlane,
          new Vector3(),
        )
        if (point) points.push(point)
      }

      if (points.length !== 4) return null
      const preset = runtime.roiSelectionPreset
      if (!preset) return null
      const config = roiCameraPresetConfig[preset]
      const xValues = points.map((point) => point.x)
      const yValues = points.map((point) => point.y)
      const zValues = points.map((point) => point.z)
      const modelMinimum = bounds.center
        .clone()
        .sub(bounds.size.clone().multiplyScalar(0.5))
      const modelMaximum = bounds.center
        .clone()
        .add(bounds.size.clone().multiplyScalar(0.5))
      return {
        clipBox: {
          plane: config.plane,
          xMin:
            config.plane === 'yz'
              ? modelMinimum.x
              : Math.min(...xValues),
          xMax:
            config.plane === 'yz'
              ? modelMaximum.x
              : Math.max(...xValues),
          yMin:
            config.plane === 'zx'
              ? modelMinimum.y
              : Math.min(...yValues),
          yMax:
            config.plane === 'zx'
              ? modelMaximum.y
              : Math.max(...yValues),
          zMin:
            config.plane === 'xy'
              ? modelMinimum.z
              : Math.min(...zValues),
          zMax:
            config.plane === 'xy'
              ? modelMaximum.z
              : Math.max(...zValues),
        },
        view: config.view,
      }
    }

    let holeCache: { rules: ComponentTransformRule[]; holes: CadHoleLoop[] } | null = null
    const resolveHolePointSelection = (clientX:number, clientY:number) => {
      const rules = transformRulesRef.current
      if (!holeCache || holeCache.rules !== rules) holeCache = { rules, holes:findCadHoleLoops(scene,rules) }
      const rect = canvas.getBoundingClientRect()
      camera.updateMatrixWorld(true)
      const project = (point:Vec3) => {
        const p = new Vector3(...point).project(camera)
        return { x:rect.left+(p.x+1)*rect.width/2, y:rect.top+(1-p.y)*rect.height/2, z:p.z }
      }
      let front: ReturnType<typeof resolveSurfaceHit> | undefined
      return pickRoundCadHole(holeCache.holes, { x:clientX,y:clientY }, project, (hole) => {
        if (!nodes.get(hole.componentId)?.group.visible) return false
        const center = new Vector3(...hole.placement.baseCenter)
        if (sectionViewRef.current.enabled && sectionClippingPlaneRef.current.distanceToPoint(center) < -1e-6) return false
        if (front === undefined) front = resolveSurfaceHit(clientX,clientY)
        const projectedCenter = project(hole.placement.baseCenter)
        if (front && project(front.point).z < projectedCenter.z-1e-7) return false
        return hole.points.some((point,index) => {
          if (index % Math.max(1,Math.floor(hole.points.length/8))) return false
          const p = project(point), hit = resolveSurfaceHit(p.x,p.y)
          return hit?.componentId === hole.componentId && new Vector3(...hit.point).distanceTo(new Vector3(...point)) <= Math.max(.05,hole.placement.widthMm!*.005)
        })
      })
    }
    const resolveBlockerAreaSelection = (
      selection: ViewerBoxDrag,
      blockerId: string,
    ) => {
      const blocker = leakPreviewStore.getState().blockers.find(
        (item) => item.id === blockerId,
      )
      if (!blocker || blocker.shape === 'ellipse') return null
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return null
      const minX = Math.min(selection.startX, selection.currentX)
      const maxX = Math.max(selection.startX, selection.currentX)
      const minY = Math.min(selection.startY, selection.currentY)
      const maxY = Math.max(selection.startY, selection.currentY)
      const rectPoints = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]]
      const marginX = (maxX-minX)*.05, marginY = (maxY-minY)*.05
      const samples = [...rectPoints, [minX-marginX, minY-marginY], [maxX+marginX, minY-marginY],
        [maxX+marginX, maxY+marginY], [minX-marginX, maxY+marginY]]
      const surface = samples.map(([x, y]) => resolveSurfaceHit(rect.left + x, rect.top + y))
        .filter((hit) => hit?.normal)
        .sort((a, b) => new Vector3(...a!.point).distanceToSquared(camera.position) - new Vector3(...b!.point).distanceToSquared(camera.position))[0]
      const reference = blockerReferenceSurfaceRef.current
      const startSurface = resolveSurfaceHit(rect.left + selection.startX, rect.top + selection.startY)
      const anchor = reference?.groupId === blockerId ? reference : startSurface?.normal ? startSurface : surface
      return projectBlockerDrag(camera, rect, selection, blocker, anchor?.normal ? { point: anchor.point, normal: anchor.normal } : null)
    }

    const resolveSurfaceHit = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      const pointer = new Vector2(
        ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1,
        -((clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1,
      )
      runtime.raycaster.setFromCamera(pointer, camera)
      const candidates = runtime.roiPreviewRoot.visible
        ? runtime.roiPreviewRoot.children.filter(
            (child): child is Mesh<BufferGeometry, Material> =>
              child instanceof Mesh &&
              (Array.isArray(
                child.geometry.userData.sourceFaceIds,
              ) ||
                Array.isArray(
                  child.geometry.userData.componentIds,
                )),
          )
        : [...nodes.values()]
            .filter((node) => node.group.visible)
            .map((node) => node.surface)
      const hits = runtime.raycaster.intersectObjects(candidates, false)

      for (const hit of hits) {
        if (sectionViewRef.current.enabled && sectionClippingPlaneRef.current.distanceToPoint(hit.point) < -1e-6) continue
        if (!(hit.object instanceof Mesh)) continue
        const hitFaceIndex = hit.faceIndex
        if (hitFaceIndex === null || hitFaceIndex === undefined) continue
        const sourceFaceIds =
          (hit.object.userData.sourceFaceIds as number[] | undefined) ??
          (hit.object.geometry.userData.sourceFaceIds as
            | number[]
            | undefined)
        const componentIds =
          (hit.object.userData.componentIds as number[] | undefined) ??
          (hit.object.geometry.userData.componentIds as
            | number[]
            | undefined)
        const sourceFaceId = sourceFaceIds?.[hitFaceIndex]
        const faceId =
          typeof sourceFaceId === 'number' &&
          Number.isSafeInteger(sourceFaceId)
          ? sourceFaceId
          : null
        const objectComponentId = Number(
          hit.object.userData.componentId,
        )
        const fallbackComponentId =
          componentIds?.[hitFaceIndex] ??
          (faceId === null
            ? null
            : scene.mesh.face_component_ids[faceId])
        const componentId =
          Number.isSafeInteger(objectComponentId)
            ? objectComponentId
            : typeof fallbackComponentId === 'number' &&
                Number.isSafeInteger(fallbackComponentId)
              ? fallbackComponentId
              : null
        if (
          componentId === null ||
          !Number.isSafeInteger(componentId)
        ) {
          continue
        }
        const worldNormal = hit.face
          ? hit.face.normal
              .clone()
              .transformDirection(hit.object.matrixWorld)
          : null
        return {
          componentId,
          faceId,
          isRoiCap: hit.object.name === 'roi-section-caps',
          normal: worldNormal
            ? ([worldNormal.x, worldNormal.y, worldNormal.z] as [
                number,
                number,
                number,
              ])
            : null,
          point: [hit.point.x, hit.point.y, hit.point.z] as [
            number,
            number,
            number,
          ],
        }
      }
      return null
    }

    const resolveEmitterSurfaceBoxSelection = (
      selection: ViewerBoxDrag,
      operation: 'add' | 'remove',
    ): { faceIds: number[]; componentIds: number[]; surfaceCount: number } | null => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return null
      const box = {
        minX: Math.min(selection.startX, selection.currentX),
        maxX: Math.max(selection.startX, selection.currentX),
        minY: Math.min(selection.startY, selection.currentY),
        maxY: Math.max(selection.startY, selection.currentY),
      }
      const seedsBySurface = new Map<string, NonNullable<ReturnType<typeof resolveSurfaceHit>>>()
      screenBoxSamplePoints(box)
        .map(([x, y]) => resolveSurfaceHit(rect.left + x, rect.top + y))
        .forEach((hit) => {
          if (!hit || hit.faceId === null) return
          const sourceFaceId = scene.mesh.face_source_ids?.[hit.faceId] ?? hit.faceId
          seedsBySurface.set(`${hit.componentId}:${sourceFaceId}`, hit)
        })
      const seeds = [...seedsBySurface.values()]
      if (seeds.length === 0) return null

      const roiFaceSet = runtime.roiPreviewRoot.visible
        ? new Set(roiFaceIdsRef.current)
        : null
      const pointTransform = createRoiPointTransform(
        runtime,
        transformRulesRef.current,
      )
      const surfaceFaces = new Set<number>()
      const selectedPatches: number[][] = []

      for (const seed of seeds) {
        if (seed.faceId === null) continue
        const component = scene.components.find(
          (candidate) => candidate.component_id === seed.componentId,
        )
        const seedNormal = scene.mesh.face_normals[seed.faceId]
        if (!component || !seedNormal) continue
        for (const faceId of component.face_indices) {
          if (roiFaceSet && !roiFaceSet.has(faceId)) continue
          if (surfaceFaces.has(faceId)) continue
          const face = scene.mesh.faces[faceId]
          const normal = scene.mesh.face_normals[faceId]
          if (!face || face.length !== 3 || !normal) continue
          const normalAlignment =
            normal[0] * seedNormal[0] +
            normal[1] * seedNormal[1] +
            normal[2] * seedNormal[2]
          if (normalAlignment < 0.35) continue
          const projected = face.map((vertexId) => {
            const source = scene.mesh.vertices[vertexId]
            if (!source) return null
            const transformed = pointTransform
              ? pointTransform(seed.componentId, source)
              : source
            const point = new Vector3(...transformed).project(camera)
            return {
              x: (point.x + 1) * 0.5 * rect.width,
              y: (1 - point.y) * 0.5 * rect.height,
              z: point.z,
            }
          })
          if (
            projected.some((point) => point === null) ||
            projected.every((point) =>
              point !== null && (point.z < -1 || point.z > 1),
            )
          ) continue
          if (!screenTriangleIntersectsBox(
            projected as [ViewerScreenPoint, ViewerScreenPoint, ViewerScreenPoint],
            box,
          )) continue

          const patch = resolveCadFacePick(
            scene,
            seed.componentId,
            faceId,
            runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null,
          )
          if (patch.some((patchFaceId) => surfaceFaces.has(patchFaceId))) continue
          patch.forEach((patchFaceId) => surfaceFaces.add(patchFaceId))
          selectedPatches.push(patch)
        }
      }

      if (selectedPatches.length === 0) return null
      const nextFaces = new Set(selectedFaceIdsRef.current)
      selectedPatches.forEach((patch) => patch.forEach((faceId) => {
        if (operation === 'remove') nextFaces.delete(faceId)
        else nextFaces.add(faceId)
      }))
      const faceIds = [...nextFaces].sort((left, right) => left - right)
      const componentIds = [...new Set(faceIds.flatMap((faceId) => {
        const componentId = scene.mesh.face_component_ids[faceId]
        return componentId == null ? [] : [componentId]
      }))].sort((left, right) => left - right)
      return {
        faceIds,
        componentIds,
        surfaceCount: selectedPatches.length,
      }
    }

    // NX-style pivot point snapping: within a small on-screen radius of the
    // click, prefer an edge endpoint (corner/intersection) first, then an
    // edge midpoint, over the exact raycast point - a rotation pivot is
    // almost always one of those two, rarely an arbitrary point on a face.
    const pivotSnapToleranceCss = 22
    const resolveEdgePivotSnap = (
      clientX: number,
      clientY: number,
      componentId: number,
    ): [number, number, number] | null => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return null

      let bestPoint: [number, number, number] | null = null
      let bestPriority = Infinity
      let bestPixelDistance = Infinity

      const consider = (point: [number, number, number], priority: number) => {
        const projected = new Vector3(
          point[0],
          point[1],
          point[2],
        ).project(camera)
        if (projected.z < -1 || projected.z > 1) return
        const screenX = rect.left + (projected.x + 1) * 0.5 * rect.width
        const screenY = rect.top + (1 - projected.y) * 0.5 * rect.height
        const pixelDistance = Math.hypot(
          screenX - clientX,
          screenY - clientY,
        )
        if (pixelDistance > pivotSnapToleranceCss) return
        if (
          priority < bestPriority ||
          (priority === bestPriority && pixelDistance < bestPixelDistance)
        ) {
          bestPoint = point
          bestPriority = priority
          bestPixelDistance = pixelDistance
        }
      }

      for (const segment of scene.mesh.feature_edge_segments) {
        if (segment.component_id !== componentId) continue
        consider(segment.start, 0)
        consider(segment.end, 0)
        consider(
          [
            (segment.start[0] + segment.end[0]) / 2,
            (segment.start[1] + segment.end[1]) / 2,
            (segment.start[2] + segment.end[2]) / 2,
          ],
          1,
        )
      }

      return bestPoint
    }

    const resolveRayObjectHit = (
      clientX: number,
      clientY: number,
    ): { id: string; kind: 'emitter' | 'receiver' } | null => {
      const rect = canvas.getBoundingClientRect()
      const pointer = new Vector2(
        ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1,
        -((clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1,
      )
      runtime.raycaster.setFromCamera(pointer, camera)
      const hits = runtime.raycaster.intersectObjects(
        runtime.placementRoot.children,
        true,
      )
      for (const hit of hits) {
        let object: Object3D | null = hit.object
        while (object && object !== runtime.placementRoot) {
          const kind = object.userData.rayObjectKind
          const id = object.userData.rayObjectId
          if (kind === 'emitter' && !emitterPointInRoi(hit.point, object.userData.emitterRoiBoxes ?? [])) break
          if (
            (kind === 'emitter' || kind === 'receiver') &&
            typeof id === 'string' &&
            !id.startsWith('__placement_preview_')
          ) {
            return { id, kind }
          }
          object = object.parent
        }
      }
      return null
    }

    let pointerDown: { x: number; y: number } | null = null
    let activePointerId: number | null = null
    const selectBlockerAt = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      runtime.raycaster.setFromCamera(new Vector2(((clientX-rect.left)/Math.max(rect.width,1))*2-1,
        -((clientY-rect.top)/Math.max(rect.height,1))*2+1), camera)
      const blocker = pickBlocker([runtime.blockerRoot, runtime.blockerSectionRoot], runtime.raycaster,
        sectionViewRef.current.enabled ? sectionClippingPlaneRef.current : null)
      if (!blocker) return false
      leakPreviewStore.getState().selectBlocker(blocker.groupId, blocker.regionId)
      const label = leakPreviewStore.getState().blockers.find((group) => group.id === blocker.groupId)?.label ?? 'Blocker'
      onStatusMessage(`${label} 선택됨`)
      return true
    }
    let rightPointerDown: { x: number; y: number } | null = null
    let rightPointerMoved = false
    let emitterSurfaceBoxDrag: 'add' | 'remove' | null = null
    let rollDrag: { lastX: number } | null = null
    let pipDrag: {
      lastX: number
      lastY: number
      mode: 'rotate' | 'pan' | 'zoom'
    } | null = null
    let pointerInPip = false
    const pointInPipViewport = (point: { x: number; y: number }) => {
      const rect = runtime.pipViewportRect
      if (!rect) return false
      return (
        point.x >= rect.x &&
        point.x <= rect.x + rect.width &&
        point.y >= rect.y &&
        point.y <= rect.y + rect.height
      )
    }
    let leakGroupDrag = false
    const handleLeakGroupPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || leakPreviewStore.getState().groupDragSelection !== 'armed' ||
        (runtime.roiPreviewRoot.visible && pointInPipViewport(canvasPoint(event)))) return
      event.preventDefault()
      event.stopImmediatePropagation()
      activePointerId = event.pointerId
      leakGroupDrag = true
      const { x, y } = canvasPoint(event)
      const selection = { startX: x, startY: y, currentX: x, currentY: y }
      boxDragRef.current = selection
      setBoxDrag(selection)
      canvas.setPointerCapture(event.pointerId)
    }
    const handlePointerDown = (event: PointerEvent) => {
      activePointerId = event.pointerId
      if (
        runtime.roiPreviewRoot.visible &&
        pointInPipViewport(canvasPoint(event)) &&
        (event.button === 0 || event.button === 1 || event.button === 2)
      ) {
        event.preventDefault()
        pointerDown = null
        rightPointerDown = null
        rightPointerMoved = event.button === 2
        if (controlsInteracting) handleControlsEnd()
        controls.enabled = false
        if (fullViewCameraSyncRef.current) {
          fullViewCameraSyncRef.current = false
          fullViewSyncBaseMainDistanceRef.current = null
          fullViewSyncBasePipDistanceRef.current = null
          setFullViewCameraSync(false)
          onStatusMessage('Full View camera sync · OFF · manual control')
        }
        pipDrag = {
          lastX: event.clientX,
          lastY: event.clientY,
          mode:
            event.button === 2
              ? 'pan'
              : event.button === 1
                ? 'zoom'
                : 'rotate',
        }
        runtime.pipUserAdjusted = true
        runtime.pipLastRenderTime = 0
        canvas.setPointerCapture(event.pointerId)
        return
      }
      if (event.button === 2) {
        rightPointerDown = { x: event.clientX, y: event.clientY }
        rightPointerMoved = false
        return
      }
      if (event.button !== 0) return
      if (
        emitterFaceSelectionArmedRef.current &&
        emitterSelectionTargetRef.current === 'surface' &&
        (event.ctrlKey || event.metaKey || event.shiftKey)
      ) {
        event.preventDefault()
        pointerDown = null
        emitterSurfaceBoxDrag = event.shiftKey ? 'remove' : 'add'
        controls.enabled = false
        const point = canvasPoint(event)
        const selection = {
          startX: point.x,
          startY: point.y,
          currentX: point.x,
          currentY: point.y,
        }
        boxDragRef.current = selection
        setBoxDrag(selection)
        canvas.setPointerCapture(event.pointerId)
        return
      }
      if (roiBoxSelectionArmedRef.current) {
        // Shift/Alt+drag stays free to roll the camera even while armed -
        // orbit is locked so a plain drag always draws the box, but the
        // user still needs some way to reorient without disarming.
        if (!blockerAreaSelectionIdRef.current && (event.shiftKey || event.altKey)) {
          event.preventDefault()
          pointerDown = null
          rollDrag = { lastX: event.clientX }
          canvas.setPointerCapture(event.pointerId)
          return
        }
        event.preventDefault()
        pointerDown = null
        controls.enabled = false
        const point = canvasPoint(event)
        const selection = {
          startX: point.x,
          startY: point.y,
          currentX: point.x,
          currentY: point.y,
        }
        boxDragRef.current = selection
        setBoxDrag(selection)
        canvas.setPointerCapture(event.pointerId)
        return
      }
      pointerDown = { x: event.clientX, y: event.clientY }
    }
    const handlePointerMove = (event: PointerEvent) => {
      pointerInPip =
        runtime.roiPreviewRoot.visible &&
        pointInPipViewport(canvasPoint(event))
      if (
        rightPointerDown &&
        Math.hypot(
          event.clientX - rightPointerDown.x,
          event.clientY - rightPointerDown.y,
        ) > 5
      ) {
        rightPointerMoved = true
      }
      if (rollDrag) {
        const dx = event.clientX - rollDrag.lastX
        rollDrag.lastX = event.clientX
        rollCamera(runtime, dx * 0.012)
        emitCameraFrame()
        return
      }
      if (pipDrag) {
        const dx = event.clientX - pipDrag.lastX
        const dy = event.clientY - pipDrag.lastY
        pipDrag.lastX = event.clientX
        pipDrag.lastY = event.clientY
        if (pipDrag.mode === 'pan') {
          panPipCamera(runtime, dx, dy)
        } else if (pipDrag.mode === 'zoom') {
          zoomPipCamera(runtime, dy * 3)
        } else {
          orbitPipCamera(runtime, dx, dy)
        }
        runtime.pipLastRenderTime = 0
        return
      }
      const selection = boxDragRef.current
      if (!selection) return
      const point = canvasPoint(event)
      const nextSelection = {
        ...selection,
        currentX: point.x,
        currentY: point.y,
      }
      boxDragRef.current = nextSelection
      setBoxDrag(nextSelection)
    }
    const handlePointerUp = (event: PointerEvent) => {
      activePointerId = null
      if (pipDrag) {
        pipDrag = null
        controls.enabled = true
        if (canvas.hasPointerCapture(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId)
        }
        return
      }
      if (event.button === 2) {
        if (
          rightPointerDown &&
          Math.hypot(
            event.clientX - rightPointerDown.x,
            event.clientY - rightPointerDown.y,
          ) > 5
        ) {
          rightPointerMoved = true
        }
        rightPointerDown = null
        return
      }
      if (event.button !== 0) return
      if (rollDrag) {
        rollDrag = null
        if (canvas.hasPointerCapture(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId)
        }
        return
      }
      const selection = boxDragRef.current
      if (selection) {
        const emitterSurfaceBoxOperation = emitterSurfaceBoxDrag
        emitterSurfaceBoxDrag = null
        controls.enabled = true
        const point = canvasPoint(event)
        const completedSelection = {
          ...selection,
          currentX: point.x,
          currentY: point.y,
        }
        boxDragRef.current = null
        setBoxDrag(null)
        if (canvas.hasPointerCapture(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId)
        }
        const movement =
          Math.abs(completedSelection.currentX - completedSelection.startX) +
          Math.abs(completedSelection.currentY - completedSelection.startY)
        if (leakGroupDrag) {
          leakGroupDrag = false
          const preview = leakPreviewStore.getState()
          if (preview.groupDragSelection !== 'armed' || movement <= 8) return
          const { startX, startY, currentX, currentY } = completedSelection
          const { width, height } = canvas.getBoundingClientRect()
          const { markers } = runtime.leakMarkerOcclusion
          const points = (markers.userData.displayPoints ?? []) as typeof preview.points
          const ids = new Set<string>()
          const world = new Vector3()
          const projected = new Vector3()
          camera.updateMatrixWorld()
          for (const point of markers.visible ? points : []) {
            if (!point.candidateId || ids.has(point.candidateId)) continue
            world.fromArray(point.position)
            projected.copy(world).project(camera)
            const x = (projected.x + 1) * width / 2
            const y = (1 - projected.y) * height / 2
            if (projected.z >= -1 && projected.z <= 1 &&
              x >= Math.min(startX, currentX) && x <= Math.max(startX, currentX) &&
              y >= Math.min(startY, currentY) && y <= Math.max(startY, currentY) &&
              runtime.leakMarkerOcclusion.isPointVisible(world, camera)) ids.add(point.candidateId)
          }
          leakPreviewStore.setState({ groupDragSelection: [...ids] })
          return
        }
        if (movement <= 8) {
          if (emitterSurfaceBoxOperation) {
            const hit = resolveSurfaceHit(event.clientX, event.clientY)
            if (!hit || hit.faceId === null) {
              onStatusMessage(
                'Emitter surface picking · 선택할 CAD Surface를 클릭하세요.',
              )
              return
            }
            const patchFaceIds = resolveCadFacePick(
              scene,
              hit.componentId,
              hit.faceId,
              runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null,
            )
            const next = modifyCadFaceSelection(
              scene,
              selectedFaceIdsRef.current,
              patchFaceIds,
              emitterSurfaceBoxOperation,
            )
            actions.setFaceSelection(next.faceIds, next.componentIds)
            onStatusMessage(
              `Emitter surface picking · Component ${hit.componentId} · surface ${emitterSurfaceBoxOperation === 'remove' ? '해제' : '추가'}`,
            )
            return
          } else {
            const groupId = blockerAreaSelectionIdRef.current
            if (groupId) {
              if (selectBlockerAt(event.clientX, event.clientY)) return
              const surface = resolveSurfaceHit(event.clientX, event.clientY)
              if (surface?.normal) {
                blockerReferenceSurfaceRef.current = { groupId, point: surface.point, normal: surface.normal }
                onStatusMessage('기준면 선택됨 · 드래그로 Block 추가')
              } else onStatusMessage('기준 CAD 면을 클릭하세요.')
              return
            }
            leakPreviewStore.getState().finishBlockerAreaSelection()
            actions.setRoiBoxSelectionArmed(false)
            onStatusMessage('영역 선택을 취소했습니다.')
            return
          }
        }

        if (movement > 8 && emitterSurfaceBoxOperation) {
          const result = resolveEmitterSurfaceBoxSelection(
            completedSelection,
            emitterSurfaceBoxOperation,
          )
          if (!result) {
            onStatusMessage(
              'Emitter surface box · 선택 박스 안에서 CAD Surface를 찾지 못했습니다.',
            )
            return
          }
          actions.setFaceSelection(result.faceIds, result.componentIds)
          onStatusMessage(
            `Emitter surface box · CAD Surface ${result.surfaceCount}개 ${emitterSurfaceBoxOperation === 'remove' ? '해제' : '추가'}`,
          )
          return
        }

        const blockerId = blockerAreaSelectionIdRef.current
        if (blockerId) {
          const patch = resolveBlockerAreaSelection(completedSelection, blockerId)
          if (patch) {
            leakPreviewStore.getState().appendBlockerRegion(blockerId, patch)
            leakPreviewStore.getState().clearDetection()
            onStatusMessage('Blocker 영역 추가 · 계속 드래그하거나 선택 완료를 누르세요.')
          } else {
            onStatusMessage('기준 CAD Face가 보이는 상태에서 영역을 다시 드래그하세요.')
          }
          actions.setRoiBoxSelectionArmed(true)
          return
        }

        const result = resolveBoxSelection(completedSelection)
        if (!result) {
          actions.setRoiBoxSelectionArmed(false)
          onStatusMessage('ROI 박스의 모델 좌표를 계산하지 못했습니다.')
          return
        }
        onRoiBoxSelectionRef.current(result)
        return
      }
      if (!pointerDown) return
      const movement = Math.hypot(
        event.clientX - pointerDown.x,
        event.clientY - pointerDown.y,
      )
      pointerDown = null
      if (movement > 5) return

      if (!pivotPickArmedRef.current && !datumFacePickArmedRef.current && !emitterFaceSelectionArmedRef.current && !materialFacePickArmedRef.current) {
        const group = leakPreviewStore.getState().blockers.find((item) => item.id === blockerAreaSelectionIdRef.current)
        if (group?.shape === 'box') {
          if (selectBlockerAt(event.clientX, event.clientY)) return
          const surface = resolveSurfaceHit(event.clientX, event.clientY)
          if (surface?.normal) {
            blockerReferenceSurfaceRef.current = { groupId: group.id, point: surface.point, normal: surface.normal }
            onStatusMessage('기준면 선택됨 · 드래그로 Block 추가')
          } else onStatusMessage('기준 CAD 면을 클릭하세요.')
          return
        }
        if (group?.shape === 'ellipse') {
          const patch = resolveHolePointSelection(event.clientX,event.clientY)
          if (patch) {
            const existing = expandBlockerGroups(leakPreviewStore.getState().blockers).find((blocker) => blocker.shape === 'ellipse' &&
              blocker.baseCenter.every((value,index) => Math.abs(value-patch.baseCenter[index]) < .01))
            if (existing) {
              leakPreviewStore.getState().selectBlocker(existing.groupId,existing.regionId)
              onStatusMessage(`${existing.label} · 기존 홀 선택됨`)
              return
            }
            leakPreviewStore.getState().appendBlockerRegion(group.id,patch)
            leakPreviewStore.getState().clearDetection()
            onStatusMessage(`원형 홀 인식 · Z ${patch.baseCenter[2].toFixed(2)} mm · ±2.5 mm 마개 추가`)
          } else if (!selectBlockerAt(event.clientX,event.clientY)) onStatusMessage('원형 홀 미인식 · 보이는 홀 중심 근처를 클릭하세요.')
          return
        }
        if (!blockerAreaSelectionIdRef.current) {
          const rect = canvas.getBoundingClientRect()
          const pixel = { x: event.clientX - rect.left, y: event.clientY - rect.top, width: rect.width, height: rect.height }
          const pixelVisible = runtime.leakMarkerOcclusion.pixelVisibilityTest(camera, pixel)
          const preview = leakPreviewStore.getState()
          const pointScale = preview.pointSizePercent / 100
          const pickedPoint = pickLeakPreviewPoint(runtime.leakMarkerOcclusion.markers, camera,
            { x: event.clientX - rect.left, y: event.clientY - rect.top }, rect,
            (point, distance) => distance <= (leakPreviewDisplayStyle.haloSize * pointScale / 2) ** 2
              ? pixelVisible(point) : runtime.leakMarkerOcclusion.isPointVisible(point, camera),
            leakPreviewDisplayStyle.pickRadius * pointScale)
          const candidateId = pickedPoint?.candidateId
          const index = preview.candidates.findIndex((candidate) => candidate.id === candidateId)
          if (candidateId && index >= 0) {
            preview.selectCandidate(candidateId, 'viewer', pickedPoint?.observation)
            onStatusMessage(`Point${index + 1} 선택됨`)
            return
          }
        }
        if (selectBlockerAt(event.clientX, event.clientY)) return
        leakPreviewStore.getState().selectBlocker(null)
      }

      const hit = resolveSurfaceHit(event.clientX, event.clientY)
      const additive = event.ctrlKey || event.metaKey || event.shiftKey

      if (pivotPickArmedRef.current) {
        if (!hit) {
          onStatusMessage(
            'Pivot picking · 모델 표면을 클릭해 회전 기준점을 선택하세요.',
          )
          return
        }
        const snapped = resolveEdgePivotSnap(
          event.clientX,
          event.clientY,
          hit.componentId,
        )
        const [x, y, z] = snapped ?? hit.point
        actions.setPivotPickPoint({ x, y, z })
        actions.setPivotPickArmed(false)
        onStatusMessage(
          snapped
            ? `Pivot picking · edge 지점에 스냅 · (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)})`
            : `Pivot picking · (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}) 선택됨`,
        )
        return
      }

      if (datumFacePickArmedRef.current) {
        if (!hit) {
          onStatusMessage(
            'Datum face picking · 기구 도면의 face를 클릭하세요.',
          )
          return
        }
        if (hit.faceId === null) {
          if (!hit.isRoiCap || !hit.normal) {
            onStatusMessage(
              'Datum face picking · 선택할 수 없는 표면입니다.',
            )
            return
          }
          // ROI section caps aren't original CAD faces (no faceId to
          // flood-fill from), but they're still a valid, well-defined flat
          // plane - offsetting a receiver from the cut plane is a normal
          // workflow, so accept the pick instead of rejecting it outright.
          const axisIndex = [0, 1, 2].reduce((best, axis) =>
            Math.abs(hit.normal![axis]) > Math.abs(hit.normal![best])
              ? axis
              : best,
          )
          const snappedNormal: [number, number, number] = [0, 0, 0]
          snappedNormal[axisIndex] = hit.normal[axisIndex] >= 0 ? 1 : -1
          // Snap to the center of the ROI box's own rectangular face on
          // this axis (not the raw click point) - the same way picking a
          // real CAD face always lands on that face's center regardless of
          // where on it you click, instead of tracking the cursor.
          const boxAxisRanges = (
            box: RoiClipBox,
          ): [
            [number, number],
            [number, number],
            [number, number] | undefined,
          ] => [
            [box.xMin, box.xMax],
            [box.yMin, box.yMax],
            box.zMin !== undefined && box.zMax !== undefined
              ? [box.zMin, box.zMax]
              : undefined,
          ]
          const capTolerance = 0.5
          const matchingBox = roiScopesRef.current
            .filter((scope) => scope.active)
            .map((scope) => scope.clipBox)
            .find((box): box is RoiClipBox => {
              if (!box) return false
              const ranges = boxAxisRanges(box)
              const cutRange = ranges[axisIndex]
              if (!cutRange) return false
              const onPlane =
                Math.abs(hit.point[axisIndex] - cutRange[0]) <=
                  capTolerance ||
                Math.abs(hit.point[axisIndex] - cutRange[1]) <= capTolerance
              if (!onPlane) return false
              return [0, 1, 2].every((axis) => {
                if (axis === axisIndex) return true
                const range = ranges[axis]
                if (!range) return true
                return (
                  hit.point[axis] >= range[0] - capTolerance &&
                  hit.point[axis] <= range[1] + capTolerance
                )
              })
            })
          const capCenter: [number, number, number] = [...hit.point]
          if (matchingBox) {
            const ranges = boxAxisRanges(matchingBox)
            for (const axis of [0, 1, 2]) {
              if (axis === axisIndex) continue
              const range = ranges[axis]
              if (range) capCenter[axis] = (range[0] + range[1]) / 2
            }
          }
          actions.setDatumFacePickResult({
            center: { x: capCenter[0], y: capCenter[1], z: capCenter[2] },
            normal: {
              x: snappedNormal[0],
              y: snappedNormal[1],
              z: snappedNormal[2],
            },
            faceIds: [],
          })
          actions.setSelectedFaceIds([])
          actions.setDatumFacePickArmed(false)
          onStatusMessage(
            matchingBox
              ? 'Datum face picking · ROI 절단면 선택됨 (절단면 중심 기준)'
              : 'Datum face picking · ROI 절단면 선택됨 (클릭 지점 기준)',
          )
          return
        }
        const datumComponent = scene.components.find(
          (candidate) => candidate.component_id === hit.componentId,
        )
        const componentFaceIds =
          datumComponent?.face_indices ?? [hit.faceId]
        // When an ROI clip is active, a face can be cut off mid-surface -
        // the coplanar patch must stay within the faces actually included
        // in the ROI, not flood-fill into the original (uncut) face and
        // center on geometry the user can't even see right now.
        const roiFaceIdSet = runtime.roiPreviewRoot.visible
          ? new Set(roiFaceIdsRef.current)
          : null
        const candidateFaceIds = roiFaceIdSet
          ? componentFaceIds.filter((faceId) => roiFaceIdSet.has(faceId))
          : componentFaceIds
        const patchFaceIds = findCadSurfaceFaceIds(
          scene,
          candidateFaceIds,
          hit.faceId,
        )
        const activeClipBoxes = runtime.roiPreviewRoot.visible
          ? roiScopesRef.current.flatMap((scope) =>
              scope.active && scope.clipBox ? [scope.clipBox] : [],
            )
          : []
        const clippedCenter = roiClippedSurfaceCentroid(
          scene,
          patchFaceIds,
          activeClipBoxes,
          createRoiPointTransform(runtime, transformRulesRef.current),
        )
        let weightedX = 0
        let weightedY = 0
        let weightedZ = 0
        let totalArea = 0
        for (const patchFaceId of patchFaceIds) {
          const centroid = scene.mesh.face_centroids[patchFaceId]
          const area = scene.mesh.face_areas_mm2[patchFaceId] ?? 0
          if (!centroid || area <= 0) continue
          weightedX += centroid[0] * area
          weightedY += centroid[1] * area
          weightedZ += centroid[2] * area
          totalArea += area
        }
        const center = clippedCenter ??
          (totalArea > 0
            ? [
                weightedX / totalArea,
                weightedY / totalArea,
                weightedZ / totalArea,
              ]
            : hit.point)
        const normalVector = scene.mesh.face_normals[hit.faceId]
        actions.setDatumFacePickResult({
          center: { x: center[0], y: center[1], z: center[2] },
          normal: {
            x: normalVector[0],
            y: normalVector[1],
            z: normalVector[2],
          },
          faceIds: patchFaceIds,
        })
        actions.setSelectedFaceIds(patchFaceIds)
        actions.setDatumFacePickArmed(false)
        onStatusMessage('Datum face picking · surface 중심 선택됨')
        return
      }

      if (!hit) {
        if (!additive) {
          actions.setSelectedComponentIds([])
          actions.setSelectedFaceIds([])
          onStatusMessage('Viewer selection을 해제했습니다.')
        }
        return
      }

      const { componentId, faceId } = hit

      if (emitterFaceSelectionArmedRef.current) {
        if (emitterSelectionTargetRef.current === 'body') {
          const selected = new Set(selectedComponentIdsRef.current)
          if (event.shiftKey) selected.delete(componentId)
          else selected.add(componentId)
          actions.setSelectedComponentIds(selected)
          onStatusMessage(
            `Emitter body picking · Component ${componentId} · Body ${event.shiftKey ? '해제' : '추가'}`,
          )
          return
        }
        if (faceId === null) {
          onStatusMessage(
            `Emitter surface picking · Component ${componentId}의 ROI 절단면은 원본 CAD face가 아니므로 발광면으로 선택할 수 없습니다.`,
          )
          return
        }
        // Surface selection uses an explicit modifier contract: ordinary or
        // Ctrl click adds the authored CAD surface, while Shift click removes
        // it. This matches Ctrl/Shift box-drag behavior.
        const patchFaceIds = resolveCadFacePick(
          scene,
          componentId,
          faceId,
          runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null,
        )
        const operation = event.shiftKey ? 'remove' : 'add'
        const next = modifyCadFaceSelection(
          scene, selectedFaceIdsRef.current, patchFaceIds, operation,
        )
        actions.setFaceSelection(next.faceIds, next.componentIds)
        onStatusMessage(
          `Emitter surface picking · Component ${componentId} · surface ${operation === 'remove' ? '해제' : '추가'}`,
        )
        return
      }

      if (materialFacePickArmedRef.current) {
        if (editingComponentIdRef.current != null && componentId !== editingComponentIdRef.current) {
          onStatusMessage('현재 Surface Property 창의 부품에서 면을 선택하세요.')
          return
        }
        if (faceId === null) {
          onStatusMessage(
            `Material face picking · Component ${componentId}의 ROI 절단면은 원본 CAD face가 아니므로 선택할 수 없습니다.`,
          )
          return
        }
        // A click should select the whole flat/curved CAD surface the user
        // sees, not the single underlying mesh triangle - expand to the
        // coplanar patch (same helper the Emitter surface picker uses), and
        // toggle add/remove regardless of modifier keys so several surfaces
        // can be gathered without holding Ctrl/Shift for each one.
        const patchFaceIds = resolveCadFacePick(
          scene,
          componentId,
          faceId,
          runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null,
        )
        const next = updateCadFaceSelection(
          scene, selectedFaceIdsRef.current, patchFaceIds, true,
        )
        const removePatch = next.faceIds.length < selectedFaceIdsRef.current.length
        actions.setFaceSelection(next.faceIds, next.componentIds)
        onStatusMessage(
          `Material face picking · Component ${componentId} · surface ${removePatch ? '해제' : '추가'}`,
        )
        return
      }

      if (faceId === null) {
        actions.setRoiCapSelection()
        onStatusMessage(
          `Viewer picking · Component ${componentId} · ROI section cap (원본 CAD 면 아님)`,
        )
        return
      }
      const patchFaceIds = resolveCadFacePick(
        scene,
        componentId,
        faceId,
        runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null,
      )
      const next = updateCadFaceSelection(
        scene, selectedFaceIdsRef.current, patchFaceIds, additive,
      )
      actions.setFaceSelection(next.faceIds, next.componentIds)
      onStatusMessage(
        next.faceIds.length === 0
          ? 'Viewer selection을 해제했습니다.'
          : `Viewer picking · Component ${componentId} · CAD face selected`,
      )
    }
    const handleDoubleClick = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      const point = {
        x: Math.min(
          Math.max(event.clientX - rect.left, 0),
          Math.max(rect.width, 1),
        ),
        y: Math.min(
          Math.max(event.clientY - rect.top, 0),
          Math.max(rect.height, 1),
        ),
      }
      if (runtime.roiPreviewRoot.visible && pointInPipViewport(point)) {
        runtime.pipUserAdjusted = false
        runtime.pipLastRenderTime = 0
        onStatusMessage('Full View PIP · 다시 전체 맞춤')
        return
      }
      fitCamera(runtime, 'Fit')
      emitCameraFrame()
      onStatusMessage('Camera preset · Fit')
    }
    const handlePipWheel = (event: WheelEvent) => {
      if (!runtime.roiPreviewRoot.visible) return
      const rect = canvas.getBoundingClientRect()
      const point = {
        x: Math.min(
          Math.max(event.clientX - rect.left, 0),
          Math.max(rect.width, 1),
        ),
        y: Math.min(
          Math.max(event.clientY - rect.top, 0),
          Math.max(rect.height, 1),
        ),
      }
      if (!pointInPipViewport(point)) return
      // Registered on the capture phase so this runs before
      // TrackballControls' own wheel listener would otherwise zoom the
      // main camera instead.
      event.preventDefault()
      event.stopImmediatePropagation()
      // Keep the ROI Full View navigation consistent with the main Viewer.
      zoomPipCamera(runtime, -event.deltaY)
      runtime.pipUserAdjusted = true
      runtime.pipLastRenderTime = 0
    }
    const handlePointerEnter = (event: PointerEvent) => {
      pointerInPip =
        runtime.roiPreviewRoot.visible &&
        pointInPipViewport(canvasPoint(event))
    }
    const handlePointerLeave = () => {
      pointerInPip = false
    }
    const fitShortcut = () => {
      if (runtime.roiPreviewRoot.visible && pointerInPip) {
        runtime.pipUserAdjusted = false
        runtime.pipLastRenderTime = 0
        onStatusMessage('Full View · Fit (F)')
        return
      }
      fitCamera(runtime, 'Fit')
      emitCameraFrame()
      onStatusMessage('Camera preset · Fit (F)')
    }
    const handlePointerCancel = () => {
      leakGroupDrag = false
      activePointerId = null
      pointerDown = null
      rightPointerDown = null
      rightPointerMoved = false
      rollDrag = null
      pipDrag = null
      emitterSurfaceBoxDrag = null
      controls.enabled = true
      boxDragRef.current = null
      setBoxDrag(null)
    }
    const handleContextMenu = (event: MouseEvent) => {
      if (
        runtime.roiPreviewRoot.visible &&
        pointInPipViewport(canvasPoint(event))
      ) {
        rightPointerDown = null
        rightPointerMoved = false
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const suppressMenu =
        rightPointerMoved ||
        roiBoxSelectionArmedRef.current ||
        emitterFaceSelectionArmedRef.current ||
        materialFacePickArmedRef.current
      rightPointerDown = null
      rightPointerMoved = false
      if (suppressMenu) {
        event.preventDefault()
        event.stopPropagation()
        return
      }

      const rayObjectHit = resolveRayObjectHit(
        event.clientX,
        event.clientY,
      )
      if (rayObjectHit) {
        onRayObjectContextMenuRef.current?.({
          clientX: event.clientX,
          clientY: event.clientY,
          ...rayObjectHit,
          returnFocusElement: canvas,
        })
        onStatusMessage(
          `${rayObjectHit.kind === 'emitter' ? 'Emitter' : 'Receiver'} menu · ${rayObjectDisplayName(rayObjectHit.kind, rayObjectHit.id)}`,
        )
        event.preventDefault()
        event.stopPropagation()
        return
      }

      const hit = resolveSurfaceHit(event.clientX, event.clientY)
      if (!hit) {
        event.preventDefault()
        event.stopPropagation()
        return
      }

      const faceEmitter =
        hit.faceId === null
          ? null
          : emittersRef.current.find(
              (emitter) =>
                emitter.enabled && emitter.visible !== false &&
                emitter.emitter_type === 'face' &&
                emitter.face_indices.includes(hit.faceId as number),
            ) ?? null
      if (faceEmitter) {
        onRayObjectContextMenuRef.current?.({
          clientX: event.clientX,
          clientY: event.clientY,
          id: faceEmitter.emitter_id,
          kind: 'emitter',
          returnFocusElement: canvas,
        })
        onStatusMessage(
          `Emitter menu · ${rayObjectDisplayName('emitter', faceEmitter.emitter_id)}`,
        )
        event.preventDefault()
        event.stopPropagation()
        return
      }

      const contextSelection = cadFaceContextSelection(scene, hit.componentId, hit.faceId,
        selectedFaceIdsRef.current, runtime.roiPreviewRoot.visible ? roiFaceIdsRef.current : null)
      actions.setFaceSelection(contextSelection.faceIds, contextSelection.componentIds)
      onComponentContextMenuRef.current?.({
        clientX: event.clientX,
        clientY: event.clientY,
        componentId: hit.componentId,
        returnFocusElement: canvas,
      })
      onStatusMessage(
        `Component menu · Component ${hit.componentId} · ${hit.faceId === null ? 'ROI 절단면' : 'CAD face selected'}`,
      )
      event.preventDefault()
      event.stopPropagation()
    }

    const prepareKeyboardNavigation = () => {
      if (!boxDragRef.current && !rollDrag && !pipDrag) return false
      const pointerId = activePointerId
      boxDragRef.current = null
      setBoxDrag(null)
      emitterSurfaceBoxDrag = null
      pointerDown = null
      rollDrag = null
      pipDrag = null
      controls.enabled = true
      // End Trackball's own pointer session too, so keyboard navigation
      // never leaves a captured pointer or a deferred mouse rotation behind.
      if (pointerId !== null) {
        canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId,pointerType:'mouse',button:0,buttons:0,bubbles:true}))
        if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
      }
      onStatusMessage('드래그 취소 · 뷰어 단축키 조작')
      return true
    }
    const pipNavigation: ViewerNavigationTarget = {
      object:runtime.pipCamera,target:runtime.pipTarget,rotateSpeed:controls.rotateSpeed,zoomSpeed:controls.zoomSpeed,
      minDistance:Math.max(runtime.originAxisBaseScale*.1,1e-3),maxDistance:runtime.originAxisBaseScale*1000,
      dispatchEvent:(event) => controls.dispatchEvent(event),
      update:() => {
        if (fullViewCameraSyncRef.current) { fullViewCameraSyncRef.current = false; setFullViewCameraSync(false) }
        runtime.pipDistance = runtime.pipCamera.position.distanceTo(runtime.pipTarget)
        runtime.pipUserAdjusted = true
        runtime.pipLastRenderTime = 0
        runtime.pipCamera.lookAt(runtime.pipTarget)
      },
    }
    const detachNavigationShortcuts = attachViewerNavigationShortcuts(canvas,controls,() => true,{
      beforeNavigate:prepareKeyboardNavigation,
      target:() => runtime.roiPreviewRoot.visible && pointerInPip ? pipNavigation : controls,
      viewport:() => runtime.roiPreviewRoot.visible && pointerInPip && runtime.pipViewportRect
        ? runtime.pipViewportRect : canvas.getBoundingClientRect(),
    })
    const detachActionShortcuts = attachViewerActionShortcuts(canvas,{fit:fitShortcut,section:() => toggleSectionViewRef.current()},prepareKeyboardNavigation)
    const detachBlockerBoxDrawing = attachBlockerBoxDrawing(canvas, () => Boolean(roiBoxSelectionArmedRef.current && blockerAreaSelectionIdRef.current &&
      !(runtime.roiPreviewRoot.visible && pointerInPip)), handlePointerDown,
      () => true)
    const detachBlockerEscape = attachBlockerDrawingEscape(() => Boolean(blockerAreaSelectionIdRef.current), () => {
      prepareKeyboardNavigation()
      leakPreviewStore.getState().finishBlockerAreaSelection()
      actions.setRoiBoxSelectionArmed(false)
      blockerAreaSelectionIdRef.current = null
      blockerReferenceSurfaceRef.current = null
      onStatusMessage('Block 추가 종료 · 생성된 형상 유지')
    })
    canvas.addEventListener('pointerdown', handleLeakGroupPointerDown, true)
    canvas.addEventListener('pointerdown', handlePointerDown)
    canvas.addEventListener('pointermove', handlePointerMove)
    canvas.addEventListener('pointerup', handlePointerUp)
    canvas.addEventListener('pointercancel', handlePointerCancel)
    canvas.addEventListener('dblclick', handleDoubleClick)
    canvas.addEventListener('contextmenu', handleContextMenu)
    canvas.addEventListener('pointerenter', handlePointerEnter)
    canvas.addEventListener('pointerleave', handlePointerLeave)
    canvas.addEventListener('wheel', handlePipWheel, {
      capture: true,
      passive: false,
    })

    return () => {
      window.cancelAnimationFrame(animationFrame)
      resizeObserver.disconnect()
      canvas.removeEventListener('pointerdown', handleLeakGroupPointerDown, true)
      canvas.removeEventListener('pointerdown', handlePointerDown)
      canvas.removeEventListener('pointermove', handlePointerMove)
      canvas.removeEventListener('pointerup', handlePointerUp)
      canvas.removeEventListener('pointercancel', handlePointerCancel)
      canvas.removeEventListener('dblclick', handleDoubleClick)
      canvas.removeEventListener('contextmenu', handleContextMenu)
      canvas.removeEventListener('pointerenter', handlePointerEnter)
      canvas.removeEventListener('pointerleave', handlePointerLeave)
      canvas.removeEventListener('wheel', handlePipWheel, {
        capture: true,
      })
      controls.removeEventListener('start', handleControlsStart)
      controls.removeEventListener('end', handleControlsEnd)
      detachNavigationShortcuts()
      detachActionShortcuts()
      detachBlockerBoxDrawing()
      detachBlockerEscape()
      controls.dispose()
      runtime.leakMarkerOcclusion.dispose()
      disposeObject(runtime.leakMarkerOcclusion.markers)
      disposeObject(runtime.leakMarkerOcclusion.blockers)
      disposeObject(threeScene)
      disposeObject(orientationScene)
      disposeObject(pipCompositeScene)
      pipRenderTarget.dispose()
      renderer.dispose()
      runtimeRef.current = null
    }
  }, [actions, onStatusMessage, scene])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    clearGroup(runtime.leakPreviewRoot)
    const markers = runtime.leakMarkerOcclusion.markers
    const reuseMarkers = markers.userData.displayPoints === visibleLeakPreviewPoints
    if (!reuseMarkers) {
      clearGroup(markers)
      markers.userData.displayPoints = visibleLeakPreviewPoints
    }
    markers.visible = leakPreviewVisualizationVisible

    const bounds = getLeakPreviewBounds(scene, transformRules)
    const markerSize = Math.max(...bounds.size, 1) * 0.012
    for (const area of leakPreviewIgnoreAreasVisible ? leakPreviewIgnoreAreas : []) {
      if (area.visible === false) continue
      for (const [regionIndex, clip] of area.regions.entries()) {
        const sizeX = Math.max(clip.xMax - clip.xMin, markerSize * 0.25)
        const sizeY = Math.max(clip.yMax - clip.yMin, markerSize * 0.25)
        const sizeZ = Math.max((clip.zMax ?? 0) - (clip.zMin ?? 0), markerSize * 0.25)
        const geometry = new BoxGeometry(sizeX, sizeY, sizeZ)
        const outline = new LineSegments(
          new EdgesGeometry(geometry),
          new LineBasicMaterial({
            color: 0x050505,
            transparent: true,
            opacity: 0.8,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        )
        geometry.dispose()
        outline.position.set(
          (clip.xMin + clip.xMax) / 2,
          (clip.yMin + clip.yMax) / 2,
          ((clip.zMin ?? 0) + (clip.zMax ?? 0)) / 2,
        )
        outline.name = `${area.id}-${regionIndex}`
        outline.renderOrder = 218
        runtime.leakPreviewRoot.add(outline)
      }
    }

    if (!leakPreviewVisualizationVisible) return
    const selectedGroupSet = new Set(selectedLeakGroupIds)
    const dragGroupSet = new Set(Array.isArray(leakGroupSelection) ? leakGroupSelection : [])
    if (visibleLeakPreviewPoints.length > 0) {
    const cachedHalo = reuseMarkers ? markers.getObjectByName('leak-preview-glow-halo') as Points | undefined : undefined
    const cachedCore = reuseMarkers ? markers.getObjectByName('leak-preview-glow-points') as Points | undefined : undefined
    const positions = cachedCore ? cachedCore.geometry.getAttribute('position').array as Float32Array : new Float32Array(visibleLeakPreviewPoints.length * 3)
    const coreColors = cachedCore ? cachedCore.geometry.getAttribute('color').array as Float32Array : new Float32Array(visibleLeakPreviewPoints.length * 3)
    const coreLow = new Color(0xffcf20)
    const coreHigh = new Color(0xffed38)
    const selectedCoreColor = new Color(0xfff7a0).toArray()
    const dimCoreColor = new Color(0xc6a731).toArray()
    const mixedCore = new Color()
    visibleLeakPreviewPoints.forEach((point, index) => {
      if (!cachedCore) positions.set(point.position, index * 3)
      const strength = Math.max(0, Math.min(1, point.relativeStrength))
      const emphasized = selectedObservation && selectedLeakCandidateId
        ? point.candidateId === selectedLeakCandidateId && point.position.every((value,i) => value === selectedObservation.position[i]) &&
          point.observerAngles?.every((value,i) => value === selectedObservation.angles[i])
        : isLeakPreviewPointHighlighted(point, leakHighlight, selectedLeakCandidateId, selectedGroupSet)
      if (dragGroupSet.size ? dragGroupSet.has(point.candidateId ?? '') : emphasized) {
        coreColors.set(selectedCoreColor, index * 3)
        return
      }
      if (dragGroupSet.size || leakHighlight || selectedLeakCandidateId || selectedLeakGroupIds.length) {
        coreColors.set(dimCoreColor, index * 3)
        return
      }
      mixedCore.copy(coreLow).lerp(coreHigh, strength).toArray(coreColors, index * 3)
    })
    if (cachedHalo && cachedCore) {
      cachedCore.geometry.getAttribute('color').needsUpdate = true
      cachedHalo.visible = true
    } else {
    const pointScale = leakPreviewStore.getState().pointSizePercent / 100
    const haloGeometry = new BufferGeometry()
    haloGeometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
    const glowHalo = new Points(
      haloGeometry,
      new PointsMaterial({
        map: createLeakPreviewDotTexture(true),
        alphaTest: 0.015,
        size: leakPreviewDisplayStyle.haloSize * pointScale,
        sizeAttenuation: false,
        transparent: true,
        opacity: leakPreviewDisplayStyle.haloOpacity,
        depthTest: true,
        depthWrite: false,
        toneMapped: false,
      }),
    )
    glowHalo.name = 'leak-preview-glow-halo'
    glowHalo.visible = true
    glowHalo.renderOrder = 219
    const coreGeometry = new BufferGeometry()
    coreGeometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
    coreGeometry.setAttribute('color', new Float32BufferAttribute(coreColors, 3))
    const glowPoints = new Points(
      coreGeometry,
      new PointsMaterial({
        map: createLeakPreviewDotTexture(false),
        alphaTest: 0.015,
        size: leakPreviewDisplayStyle.coreSize * pointScale,
        sizeAttenuation: false,
        vertexColors: true,
        transparent: true,
        opacity: leakPreviewDisplayStyle.coreOpacity,
        depthTest: true,
        depthWrite: false,
        toneMapped: false,
      }),
    )
    glowPoints.name = 'leak-preview-glow-points'
    glowPoints.userData.leakCandidateIds = visibleLeakPreviewPoints.map((point) => point.candidateId)
    glowPoints.userData.leakPoints = visibleLeakPreviewPoints
    glowPoints.renderOrder = 220
    runtime.leakMarkerOcclusion.markers.add(glowHalo, glowPoints)
    }
    }

    const selected = selectedLeakObservation
    if (selected?.representativePath && !staleBlockerPaths) {
      const addArrow = (start: number[], end: number[], color: number, name: string) => {
        const origin = new Vector3(...start)
        const delta = new Vector3(...end).sub(origin)
        const length = delta.length()
        if (length < 1e-8) return
        const arrow = new ArrowHelper(delta.normalize(), origin, length, color, Math.min(length * .25, markerSize * 3), Math.min(length * .12, markerSize * 1.5))
        arrow.name = name
        arrow.traverse((object) => {
          object.renderOrder = 230
          const material = (object as Mesh).material
          for (const item of Array.isArray(material) ? material : material ? [material] : []) {
            item.depthTest = true; item.depthWrite = false; item.toneMapped = false
          }
        })
        runtime.leakPreviewRoot.add(arrow)
      }
      const length = Math.max(markerSize * 10, Math.max(...getLeakPreviewBounds(scene, transformRules).size) * .12)
      for (const segment of leakPreviewArrowSegments(selected, length)) {
        addArrow(segment.start, segment.end, segment.kind === 'ray' ? 0xff7a00 : 0x38bdf8,
          segment.kind === 'ray' ? 'leak-preview-representative-ray' : 'leak-preview-observer-direction')
      }
      // Intermediate reflections are path annotations, not luminous Leak points.
      // Exclude the source, visible endpoint and external observer endpoint.
      const reflections = selected.representativePath.slice(1, -2)
      if (reflections.length) {
        const geometry = new BufferGeometry()
        geometry.setAttribute('position', new Float32BufferAttribute(reflections.flat(), 3))
        const dots = new Points(geometry, new PointsMaterial({
          color: 0xff7a00,
          size: 3,
          sizeAttenuation: false,
          depthTest: true,
          depthWrite: false,
          toneMapped: false,
        }))
        dots.name = 'leak-preview-reflection-points'
        dots.renderOrder = 230
        runtime.leakPreviewRoot.add(dots)
      }
      const clip = selected.clipBox
      const sizeX = Math.max(clip.xMax - clip.xMin, markerSize)
      const sizeY = Math.max(clip.yMax - clip.yMin, markerSize)
      const sizeZ = Math.max((clip.zMax ?? 0) - (clip.zMin ?? 0), markerSize)
      const boxGeometry = new BoxGeometry(sizeX, sizeY, sizeZ)
      const outline = new LineSegments(
        new EdgesGeometry(boxGeometry),
        new LineBasicMaterial({
          color: 0xff7a00,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        }),
      )
      boxGeometry.dispose()
      outline.position.set(
        (clip.xMin + clip.xMax) / 2,
        (clip.yMin + clip.yMax) / 2,
        ((clip.zMin ?? 0) + (clip.zMax ?? 0)) / 2,
      )
      outline.name = 'leak-preview-selected-roi'
      outline.renderOrder = 225
      runtime.leakPreviewRoot.add(outline)
    }
  }, [pointViewMode, selectedLeakObservation, leakHighlight, leakPreviewResult, leakPreviewCandidates, leakPreviewIgnoreAreas, leakPreviewIgnoreAreasVisible, visibleLeakPreviewPoints, leakPreviewVisualizationVisible, scene, selectedLeakCandidateId, selectedLeakGroupIds, leakGroupSelection, staleBlockerPaths, transformRules])

  useEffect(() => leakPreviewStore.subscribe((state, previous) => {
    if (state.pointSizePercent === previous.pointSizePercent) return
    const markers = runtimeRef.current?.leakMarkerOcclusion.markers
    const pointScale = state.pointSizePercent / 100
    const halo = markers?.getObjectByName('leak-preview-glow-halo') as Points<BufferGeometry, PointsMaterial> | undefined
    const core = markers?.getObjectByName('leak-preview-glow-points') as Points<BufferGeometry, PointsMaterial> | undefined
    if (halo) halo.material.size = leakPreviewDisplayStyle.haloSize * pointScale
    if (core) core.material.size = leakPreviewDisplayStyle.coreSize * pointScale
  }), [])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    syncBlockerDisplays(runtime.leakMarkerOcclusion.blockers,
      expandBlockerGroups(leakPreviewBlockers).filter(blocker => blocker.enabled).map(blocker => ({ ...blocker, visible: true })), null, null)
    syncBlockerDisplays(runtime.blockerRoot, leakPreviewBlockersVisible ? expandBlockerGroups(leakPreviewBlockers) : [],
      selectedBlocker, sectionView.enabled ? sectionClippingPlaneRef.current : null)
  }, [leakPreviewBlockers, leakPreviewBlockersVisible, selectedBlocker, sectionView.enabled, scene])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    fitCamera(runtime, cameraPreset)
    if (cameraPreset === 'Fit' && runtime.roiPreviewRoot.visible) {
      // The toolbar Fit command applies to both visible viewports. Without
      // this reset the PIP can remain at a stale manual zoom/pan while only
      // the ROI camera is fitted.
      runtime.pipUserAdjusted = false
      runtime.pipLastRenderTime = 0
    }
    onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))
    if (
      roiBoxSelectionArmed &&
      !blockerAreaSelectionId &&
      Object.prototype.hasOwnProperty.call(
        roiCameraPresetConfig,
        cameraPreset,
      )
    ) {
      // The armed-selection plane (which axis the drag box is unbounded
      // on) follows whichever ROI preset is active - switching views
      // mid-arm must update it too, or a box drawn from the new view
      // gets resolved against the old view's plane.
      const preset = cameraPreset as RoiCameraPreset
      runtime.roiSelectionPreset = preset
      onStatusMessage(
        `ROI 박스 선택 · ${preset} view · 왼쪽 드래그로 범위를 지정하세요.`,
      )
    }
  }, [blockerAreaSelectionId, cameraPreset, cameraRequestId, onStatusMessage, roiBoxSelectionArmed, scene])

  useEffect(() => {
    previousObserverCamera.current = null
  }, [scene])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime || !observerCameraRequest || observerCameraRequest.sceneToken !== scene.metadata.scene_token) return
    const { camera, controls } = runtime
    if (!observerCameraRequest.candidate) {
      if (previousObserverCamera.current) {
        restoreObserverCamera(camera, controls.target, previousObserverCamera.current)
        previousObserverCamera.current = null
        controls.update()
        onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))
      }
      return
    }
    const pose = observerViewPose(observerCameraRequest.candidate,
      new Box3().setFromObject(runtime.modelRoot), camera.aspect,
      createCandidateReceiver(observerCameraRequest.candidate, 1, scene, transformRules))
    if (!pose) return
    previousObserverCamera.current ??= captureObserverCamera(camera, controls.target)
    camera.position.copy(pose.position)
    camera.up.copy(pose.up)
    camera.near = pose.near
    camera.far = pose.far
    camera.zoom = 1
    camera.viewHeight = pose.height
    controls.target.copy(pose.target)
    camera.lookAt(pose.target)
    camera.setParallel(true)
    controls.update()
    onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))
  }, [observerCameraRequest])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    runtime.axisScalePercent = axisScalePercent
    runtime.globalOriginAxes.scale.setScalar(
      runtime.originAxisBaseScale * (axisScalePercent / 50),
    )
  }, [axisScalePercent])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    clearGroup(runtime.pivotMarkerRoot)
    if (!pivotPreviewPoint) {
      runtime.pivotMarkerRoot.visible = false
      return
    }
    const marker = createPivotMarker(runtime.originAxisBaseScale * 0.6)
    marker.position.set(
      pivotPreviewPoint.x,
      pivotPreviewPoint.y,
      pivotPreviewPoint.z,
    )
    runtime.pivotMarkerRoot.add(marker)
    runtime.pivotMarkerRoot.visible = true
  }, [pivotPreviewPoint])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return

    runtime.controls.noRotate = roiBoxSelectionArmed
    if (blockerAreaSelectionId && leakPreviewStore.getState().blockers.find((group) => group.id === blockerAreaSelectionId)?.shape === 'ellipse') {
      onStatusMessage('홀 선택 중 · 원형 홀 중심 근처 클릭')
    }
    if (roiBoxSelectionArmed) {
      if (!runtime.roiSelectionCameraPose) {
        runtime.roiSelectionCameraPose = {
          far: runtime.camera.far,
          fov: runtime.camera.fov,
          near: runtime.camera.near,
          position: runtime.camera.position.clone(),
          target: runtime.controls.target.clone(),
          up: runtime.camera.up.clone(),
        }
        // Always start ROI box selection from the top-down plan view
        // rather than whichever axis happens to be nearest to the current
        // camera angle - for thin/elongated models (e.g. a flat panel),
        // "nearest" can land on a near-degenerate edge-on view that's
        // useless for drawing a box, and users have no way to predict it.
        runtime.roiSelectionPreset = blockerAreaSelectionId ? null : 'XY'
      }
      runtime.roiPreviewRoot.visible = false
      runtime.modelRoot.visible = true
      if (blockerAreaSelectionId) {
        onStatusMessage('Block 선택 중 · 왼쪽 드래그로 영역 추가 · F3 회전')
        return
      }
      const preset = runtime.roiSelectionPreset ?? 'XY'
      fitCamera(runtime, preset)
      // The auto-snap-to-nearest-axis above moves the camera directly on
      // the runtime without going through the cameraPreset prop, so the
      // toolbar button/pill would otherwise keep showing whatever preset
      // was active before arming (e.g. "Iso") while the view is actually
      // locked to a different one - report the real preset back so the UI
      // stays in sync.
      onCameraPresetChangeRef.current?.(preset)
      onStatusMessage(
        `ROI 박스 선택 · ${preset} view · 왼쪽 드래그로 범위를 지정하세요.`,
      )
    }
  }, [blockerAreaSelectionId, onStatusMessage, roiBoxSelectionArmed, scene])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return

    const activeBoxScopes = roiScopes.filter(
      (scope) => scope.active && scope.clipBox,
    )
    const showRoiPreview =
      activeBoxScopes.length > 0 && !roiBoxSelectionArmed
    if (!showRoiPreview) {
      // Next time an ROI preview appears, reframe the PIP fresh instead of
      // keeping wherever the user last dragged it.
      runtime.pipUserAdjusted = false
      clearGroup(runtime.roiBoundsMarker)
    }
    // Full View needs a separately clipped ROI overlay. Reusing the source
    // triangle selection makes a large triangle extend far outside a small
    // rectangular ROI and look like a broken orange tail.
    const roiPointTransform = createRoiPointTransform(
      runtime,
      transformRules,
    )
    const previewKey = JSON.stringify({
      scopes: activeBoxScopes.map((scope) => ({
        id: scope.id,
        box: scope.clipBox,
        faces: scope.components.flatMap(
          (component) => component.faceIds,
        ),
      })),
      hiddenComponentIds,
      deletedComponentIds,
      renderMode,
      surfaceOpacity,
      componentColorOverrides,
      componentTransforms: transformRules
        .filter(
          (rule) =>
            rule.enabled && rule.targetType === 'component',
        )
        .map((rule) => ({
          componentId: rule.componentId,
          move: rule.move,
          tilt: rule.tilt,
        })),
      materialAssignments: materialAssignments
        .filter((assignment) => assignment.enabled)
        .map((assignment) => ({
          assignmentId: assignment.assignmentId,
          componentId: assignment.componentId,
          targetType: assignment.targetType,
          faceIds: assignment.faceIds,
          baseMaterialId: assignment.baseMaterialId,
          surfaceId: assignment.surfaceId,
        })),
    })

    const roiGeometryChanged = runtime.roiPreviewKey !== previewKey
    if (
      showRoiPreview &&
      (roiGeometryChanged ||
        runtime.roiPreviewRoot.children.length === 0 ||
        runtime.roiBoundsMarker.children.length === 0)
    ) {
      const shouldInitialFit = runtime.roiPreviewKey.length === 0
      if (roiGeometryChanged) {
        // A new/edited ROI must start with the complete CAD fitted in Full
        // View; manual PIP navigation from the previous ROI is not reusable.
        runtime.pipUserAdjusted = false
        runtime.pipLastRenderTime = 0
      }
      clearGroup(runtime.roiPreviewRoot)
      clearGroup(runtime.roiBoundsMarker)
      const boxFaceIds = [
        ...new Set(
          activeBoxScopes.flatMap((scope) =>
            scope.components.flatMap(
              (component) => component.faceIds,
            ),
          ),
        ),
      ]
      const clipBoxes = activeBoxScopes.flatMap((scope) =>
        scope.clipBox ? [scope.clipBox] : [],
      )
      const clipped = buildRoiClippedGeometries(
        scene,
        boxFaceIds,
        clipBoxes,
        [...hiddenComponentIds, ...deletedComponentIds],
        roiPointTransform,
      )
      if (clipped) {
        const fullViewRoi = new Mesh(
          clipped.surfaceGeometry,
          new MeshBasicMaterial({
            color: 0xffa21a,
            transparent: true,
            opacity: 0.72,
            side: DoubleSide,
            depthTest: true,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -3,
            polygonOffsetUnits: -3,
            toneMapped: false,
          }),
        )
        fullViewRoi.name = 'full-view-roi-clipped-highlight'
        // The ROI preview owns this geometry. Full View only shares it so a
        // multi-million-triangle CAD does not allocate a second ROI copy.
        fullViewRoi.userData.sharedGeometry = true
        fullViewRoi.renderOrder = 84
        runtime.roiBoundsMarker.add(fullViewRoi)
      }
      if (clipped) {
        const isWireframe = renderMode === 'Wireframe'
        if (!isWireframe) {
          applyRoiComponentVertexColors(
            clipped.surfaceGeometry,
            scene,
            componentColorOverrides,
          )
        }
        const surfaceMaterial = isWireframe
          ? new MeshBasicMaterial({
              color: 0x263b4d,
              transparent: true,
              opacity: wireframeSurfaceOpacity,
              side: DoubleSide,
              depthTest: true,
              depthWrite: true,
              toneMapped: false,
            })
          : new MeshStandardMaterial({
              color: 0xffffff,
              vertexColors: true,
              roughness: 0.72,
              metalness: 0.04,
              // The ROI surface is still the original CAD skin. Smooth its
              // tessellation normals; only the newly generated section caps
              // below should remain flat shaded.
              flatShading: false,
              transparent: surfaceOpacity < 1,
              opacity: surfaceOpacity,
              side: DoubleSide,
              depthTest: true,
              depthWrite: surfaceOpacity >= 1,
            })
        const surface = new Mesh(
          clipped.surfaceGeometry,
          surfaceMaterial,
        )
        surface.name = 'roi-clipped-surface'
        runtime.roiPreviewRoot.add(surface)

        if (clipped.capGeometry) {
          const capMaterial = createRoiCapMaterial(isWireframe, surfaceOpacity)
          const caps = new Mesh(
            clipped.capGeometry,
            capMaterial,
          )
          caps.name = 'roi-section-caps'
          caps.renderOrder = 1
          runtime.roiPreviewRoot.add(caps)
        }

        const showEdges = renderMode !== 'Surface'
        if (showEdges && clipped.featureEdgeGeometry) {
          if (isWireframe) {
            const hiddenFeatureEdges = new LineSegments(
              clipped.featureEdgeGeometry.clone(),
              new LineBasicMaterial({
                color: 0x8aa4b8,
                transparent: true,
                opacity: 0.16,
                depthTest: false,
                depthWrite: false,
              }),
            )
            hiddenFeatureEdges.name = 'roi-hidden-feature-edges'
            hiddenFeatureEdges.renderOrder = 2
            runtime.roiPreviewRoot.add(hiddenFeatureEdges)
          }
          const featureEdges = new LineSegments(
            clipped.featureEdgeGeometry,
            new LineBasicMaterial({
              color: isWireframe ? wireframeEdgeColor : surfaceEdgeColor,
              transparent: true,
              opacity: isWireframe ? 0.82 : 0.88,
              depthTest: true,
              depthWrite: false,
            }),
          )
          featureEdges.name = 'roi-feature-edges'
          featureEdges.renderOrder = 3
          runtime.roiPreviewRoot.add(featureEdges)
        }
        if (showEdges && clipped.capEdgeGeometry) {
          const capEdges = new LineSegments(
            clipped.capEdgeGeometry,
            new LineBasicMaterial({
              color: isWireframe ? 0xe0f2fe : surfaceEdgeColor,
              transparent: true,
              opacity: isWireframe ? 0.72 : 0.9,
              depthTest: true,
              depthWrite: false,
            }),
          )
          capEdges.name = 'roi-cap-edges'
          capEdges.renderOrder = 4
          runtime.roiPreviewRoot.add(capEdges)
        }


        runtime.roiPreviewRoot.userData.capLoopCount =
          clipped.capLoopCount
        runtime.roiPreviewRoot.userData.clippedTriangleCount =
          clipped.clippedTriangleCount
        runtime.roiPreviewRoot.userData.clippedVertexCount =
          clipped.clippedVertexCount
        runtime.roiPreviewRoot.visible = true
        runtime.modelRoot.visible = false
        runtime.roiPreviewKey = previewKey
        if (
          !restoreRoiSelectionCameraPose(runtime) &&
          shouldInitialFit
        ) {
          fitCamera(runtime, 'Fit')
        }
        onStatusMessage(
          clipped.openChainCount > 0
            ? `ROI isolated surface 생성됨 · 열린 Cap 경계 ${clipped.openChainCount}개`
            : 'ROI isolated solid 생성됨',
        )
      } else {
        clearGroup(runtime.roiPreviewRoot)
        runtime.roiPreviewRoot.visible = false
        runtime.modelRoot.visible = true
        runtime.roiPreviewKey = previewKey
        restoreRoiSelectionCameraPose(runtime)
        onStatusMessage(
          'ROI clipping geometry를 생성하지 못했습니다.',
        )
      }
    } else if (
      showRoiPreview &&
      runtime.roiPreviewRoot.children.length > 0
    ) {
      runtime.roiPreviewRoot.visible = true
      runtime.modelRoot.visible = false
      restoreRoiSelectionCameraPose(runtime)
    } else if (!showRoiPreview) {
      runtime.roiPreviewRoot.visible = false
      runtime.modelRoot.visible = true
      if (!roiBoxSelectionArmed) {
        restoreRoiSelectionCameraPose(runtime)
      }
    }

    if (!runtime.roiSelectionRoot) {
      runtime.roiSelectionRoot = new Group()
      runtime.roiSelectionRoot.name = 'roi-selection-overlay-root'
      runtime.scene.add(runtime.roiSelectionRoot)
    }
    clearGroup(runtime.roiSelectionRoot)
    runtime.roiSelectionRoot.visible = false
    const selectionHighlight = resolveViewerHighlight(
      { selectionKind, selectedFaceIds, selectedComponentIds },
      (emitterFaceSelectionArmed && emitterSelectionTarget === 'surface') ||
        materialFacePickArmed || datumFacePickArmed,
      editingComponentMode === 'transform' ? editingComponentId : null,
    )
    const selectedRoiComponentIds = new Set(selectionHighlight.componentIds)
    const activeRoiFaceIds = [
      ...new Set(
        activeBoxScopes.flatMap((scope) =>
          scope.components.flatMap(
            (component) => component.faceIds,
          ),
        ),
      ),
    ]
    const activeRoiFaceSet = new Set(activeRoiFaceIds)
    const selectionFaceIds =
      selectionHighlight.componentIds.length === 0
      ? selectionHighlight.faceIds.filter((faceId) =>
          activeRoiFaceSet.has(faceId),
        )
      : [
          ...new Set(
            activeBoxScopes.flatMap((scope) =>
              scope.components
                .filter((component) =>
                  selectedRoiComponentIds.has(
                    component.componentId,
                  ),
                )
                .flatMap((component) => component.faceIds),
            ),
          ),
        ]


    const groupFaceIdsByComponent = (faceIds: readonly number[]) => {
      const grouped = new Map<number, number[]>()
      for (const faceId of faceIds) {
        const componentId = scene.mesh.face_component_ids[faceId]
        if (componentId == null) continue
        const componentFaceIds = grouped.get(componentId)
        if (componentFaceIds) componentFaceIds.push(faceId)
        else grouped.set(componentId, [faceId])
      }
      return grouped
    }

    const displayEmitters = emitters.filter((emitter) => emitter.visible !== false)
    const visibleEmitters = placementPreviewEmitter
      ? [...displayEmitters.filter((emitter) => emitter.emitter_id !== placementPreviewEmitter.emitter_id), placementPreviewEmitter]
      : displayEmitters
    const enabledFaceEmitters = visibleEmitters.filter(
      (emitter) =>
        emitter.enabled && emitter.visible !== false && emitter.emitter_type === 'face',
    )
    const enabledBodyEmitters = enabledFaceEmitters.filter(
      (emitter) => (emitter.source_component_ids?.length ?? 0) > 0,
    )
    const enabledFaceEmitterSets = enabledFaceEmitters.map((emitter) => ({
      emitter,
      faceIds: new Set(emitter.face_indices),
      faceIdsByComponent: groupFaceIdsByComponent(emitter.face_indices),
    }))

    const roiSurface = runtime.roiPreviewRoot.getObjectByName('roi-clipped-surface') as Mesh<BufferGeometry, Material | Material[]> | undefined
    if (showRoiPreview && roiSurface) {
      const previousMaterials = Array.isArray(roiSurface.material) ? roiSurface.material : [roiSurface.material]
      roiSurface.material = roiSurfaceAppearance(roiSurface.geometry, scene, {
        assignments: materialAssignments, colorOverrides: componentColorOverrides,
        faceColors: faceDisplayColors,
        selectedFaceIds: selectionFaceIds,
        emitterFaceIds: enabledFaceEmitters.flatMap((emitter) => emitter.face_indices),
        selectionColor: emitterFaceSelectionArmed ? selectedFaceHighlightColorArmed : selectedComponentSurfaceColor,
        selectionStrength: materialFacePickArmed || datumFacePickArmed ? 0.72 : 0.6,
        wireframe: renderMode === 'Wireframe', opacity: surfaceOpacity,
      })
      previousMaterials.forEach((material) => material.dispose())
      if (
        emitterFaceSelectionArmed &&
        emitterSelectionTarget === 'surface' &&
        selectionFaceIds.length
      ) {
        const frame = resolveFacePlacementFrame(scene, selectionFaceIds)
        if (frame) {
          const selectedBounds = new Box3()
          const selectedIds = new Set(selectionFaceIds)
          const positions = roiSurface.geometry.getAttribute('position')
          const sourceIds = roiSurface.geometry.userData.sourceFaceIds as number[]
          for (const [index, faceId] of sourceIds.entries()) {
            if (!selectedIds.has(faceId)) continue
            for (let corner = 0; corner < 3; corner += 1) {
              selectedBounds.expandByPoint(new Vector3().fromBufferAttribute(positions, index * 3 + corner))
            }
          }
          const componentId = scene.mesh.face_component_ids[selectionFaceIds[0]]
          const normalEnd: [number, number, number] = [frame.center[0] + frame.normal[0], frame.center[1] + frame.normal[1], frame.center[2] + frame.normal[2]]
          const origin = roiPointTransform && componentId != null ? roiPointTransform(componentId, frame.center) : frame.center
          const end = roiPointTransform && componentId != null ? roiPointTransform(componentId, normalEnd) : normalEnd
          runtime.roiSelectionRoot.add(createDirectionArrow('roi-selected-emitter-direction',
            selectedBounds.isEmpty() ? new Vector3(...origin) : selectedBounds.getCenter(new Vector3()),
            new Vector3(...end).sub(new Vector3(...origin)).normalize(),
            MathUtils.clamp(Math.min(frame.width, frame.height) * 0.18, 2, 18), emitterDirectionColor))
          runtime.roiSelectionRoot.visible = true
        }
      }
    }

    clearGroup(runtime.placementRoot)
    const basePlacementEmitters = placementPreviewEmitter
      ? [
          ...displayEmitters.filter(
            (emitter) =>
              emitter.emitter_id !==
              placementPreviewEmitter.emitter_id,
          ),
          placementPreviewEmitter,
        ]
      : displayEmitters
    const hasSavedLeakPreviewBodyPlane = emitters.some(
      (emitter) => emitter.reference_mode === 'leak_preview_body_plane',
    )
    const leakPreviewBodyPlanes = leakPreviewSourceMode === 'body' && !hasSavedLeakPreviewBodyPlane
      ? createLeakPreviewBodyEmitters(
          scene,
          leakPreviewSourceComponentIds,
          transformRules,
          Math.max(1, leakPreviewSourceComponentIds.length),
          false,
        )
      : []
    const placementEmitters = [
      ...basePlacementEmitters,
      ...leakPreviewBodyPlanes,
    ]
    const placementReceivers = placementPreviewReceiver
      ? [
          ...receivers.filter(
            (receiver) =>
              receiver.receiver_id !==
              placementPreviewReceiver.receiver_id,
          ),
          placementPreviewReceiver,
        ]
      : receivers
    const activePlacementClipBoxes = showRoiPreview && runtime.roiPreviewRoot.visible
      ? activeBoxScopes.flatMap((scope) => scope.clipBox ? [scope.clipBox] : [])
      : []
    for (const emitter of placementEmitters) {
      if (!emitter.enabled || emitter.visible === false) continue
      if (emitter.aim?.enabled || emitter.emitter_id === LOCAL_FORWARD_EMITTER_ID) {
        let sourceCenter = emitter.center
        if (emitter.emitter_type === 'face') {
          const bodyComponentIds = emitter.source_component_ids ?? []
          const clippedCenter = emitter.face_indices.length > 0
            ? roiClippedSurfaceCentroid(
                scene,
                emitter.face_indices,
                activePlacementClipBoxes,
                roiPointTransform,
              )
            : null
          const weightedCenter = new Vector3()
          let totalArea = 0
          if (bodyComponentIds.length > 0) {
            for (const componentId of bodyComponentIds) {
              const component = scene.components.find(
                (candidate) => candidate.component_id === componentId,
              )
              if (!component) continue
              const point = component.bbox_min.map(
                (value, axis) => (value + component.bbox_max[axis]) * 0.5,
              ) as Vec3
              const transformed = roiPointTransform
                ? roiPointTransform(componentId, point)
                : point
              const area = Math.max(component.area_mm2, 1)
              weightedCenter.addScaledVector(new Vector3(...transformed), area)
              totalArea += area
            }
          } else {
            for (const faceId of emitter.face_indices) {
              const point = scene.mesh.face_centroids[faceId]
              const area = scene.mesh.face_areas_mm2[faceId] ?? 0
              if (!point || area <= 0) continue
              const componentId = scene.mesh.face_component_ids?.[faceId]
              const transformed = roiPointTransform && componentId != null
                ? roiPointTransform(componentId, point)
                : point
              weightedCenter.addScaledVector(new Vector3(...transformed), area)
              totalArea += area
            }
          }
          sourceCenter = clippedCenter ??
            (totalArea > 0 ? weightedCenter.multiplyScalar(1 / totalArea).toArray() : null)
        }
        if (sourceCenter) {
          if (emitter.emitter_id === LOCAL_FORWARD_EMITTER_ID) {
            const geometry = new BufferGeometry()
            geometry.setAttribute('position', new Float32BufferAttribute(sourceCenter, 3))
            const marker = new Points(geometry, new PointsMaterial({
              map: createLeakPreviewDotTexture(false), alphaTest: .15, color: 0x22d3ee,
              size: 12, sizeAttenuation: false, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
            }))
            marker.name = 'local-forward-emitter-marker'
            marker.renderOrder = 280
            runtime.placementRoot.add(marker)
          }
          const aimOverlay = createEmitterAimOverlay(emitter, sourceCenter)
          if (aimOverlay) {
            aimOverlay.userData.rayObjectKind = 'emitter'
            aimOverlay.userData.rayObjectId = emitter.emitter_id
            runtime.placementRoot.add(aimOverlay)
          }
        }
      }
      if (
        !emitter.enabled ||
        emitter.emitter_type === 'face' ||
        !emitter.center ||
        !emitter.u_axis ||
        !emitter.v_axis ||
        !emitter.width_mm ||
        !emitter.height_mm
      ) {
        continue
      }
      const fallbackNormal = new Vector3(...emitter.u_axis)
        .cross(new Vector3(...emitter.v_axis))
        .normalize()
        .toArray()
      const emitterPlane = createPlacementPlane(
        `emitter-plane-${emitter.emitter_id}`,
        emitter.center,
        emitter.u_axis,
        emitter.v_axis,
        emitter.aim?.enabled
          ? emitter.aim.mode === 'sphere'
            ? emitterSphereDirection(emitter.aim)
            : new Vector3(...emitter.aim.center).sub(new Vector3(...emitter.center)).normalize().toArray()
          : emitter.custom_normal ?? fallbackNormal,
        emitter.width_mm,
        emitter.height_mm,
        emitterOverlayColor,
        emitterDirectionColor,
        emitter.aim?.enabled ? false : emitter.normal_flip,
        !emitter.aim?.enabled && emitter.emission_direction === 'both',
        emitter === placementPreviewEmitter ? 0.42 : 0.28,
        true,
      )
      emitterPlane.userData.rayObjectKind = 'emitter'
      emitterPlane.userData.rayObjectId = emitter.emitter_id
      if (emitter.aim?.enabled && emitter.aim.mode === 'sphere') {
        const arrow = emitterPlane.getObjectByName(`emitter-plane-${emitter.emitter_id}-direction`)
        if (arrow) arrow.visible = false
      }
      runtime.placementRoot.add(emitterPlane)
    }
    for (const receiver of placementReceivers) {
      if (
        !receiver.enabled ||
        !receiver.u_axis ||
        !receiver.v_axis
      ) {
        continue
      }
      const receiverPlane = createPlacementPlane(
        `receiver-plane-${receiver.receiver_id}`,
        receiver.center,
        receiver.u_axis,
        receiver.v_axis,
        receiver.normal,
        receiver.width_mm,
        receiver.height_mm,
        receiverOverlayColor,
        receiverOverlayColor,
        receiver.normal_flip,
        false,
        receiver === placementPreviewReceiver ? 0.34 : 0.14,
        false,
        true,
      )
      receiverPlane.userData.rayObjectKind = 'receiver'
      receiverPlane.userData.rayObjectId = receiver.receiver_id
      if (sectionView.enabled) {
        setObjectClippingPlane(
          receiverPlane,
          sectionClippingPlaneRef.current,
        )
      }
      runtime.placementRoot.add(receiverPlane)
    }

    if (showRoiPreview && runtime.roiPreviewRoot.visible) {
      const roiClipBoxes = activeBoxScopes.flatMap((scope) =>
        scope.clipBox ? [scope.clipBox] : [],
      )
      for (const { emitter, faceIds } of enabledFaceEmitterSets) {
        const componentFaceGroups = new Map<number, number[]>()
        for (const faceId of faceIds) {
          if (!activeRoiFaceSet.has(faceId)) continue
          const componentId =
            scene.mesh.face_component_ids[faceId]
          if (
            componentId === null ||
            !Number.isSafeInteger(componentId)
          ) {
            continue
          }
          const group = componentFaceGroups.get(componentId) ?? []
          group.push(faceId)
          componentFaceGroups.set(componentId, group)
        }

        for (const [componentId, emitterFaceIds] of componentFaceGroups) {
          const unavailableComponentIds = [
            ...hiddenComponentIds,
            ...deletedComponentIds,
            ...scene.components
              .map((component) => component.component_id)
              .filter((candidateId) => candidateId !== componentId),
          ]
          const clippedEmitter = buildRoiClippedGeometries(
            scene,
            emitterFaceIds,
            roiClipBoxes,
            unavailableComponentIds,
            roiPointTransform,
            { includeCaps: false, includeFeatureEdges: false },
          )
          if (!clippedEmitter) continue

          const emitterRoot = new Group()
          emitterRoot.name = `roi-emitter-reference-${emitter.emitter_id}-${componentId}`
          emitterRoot.userData.rayObjectKind = 'emitter'
          emitterRoot.userData.rayObjectId = emitter.emitter_id
          const emitterBoundary = new LineSegments(
            new EdgesGeometry(clippedEmitter.surfaceGeometry, 24),
            new LineBasicMaterial({
              color: 0xfef08a,
              transparent: true,
              opacity: 0.96,
              depthTest: true,
              depthWrite: false,
              toneMapped: false,
            }),
          )
          emitterBoundary.name = `${emitterRoot.name}-boundary`
          emitterBoundary.renderOrder = 39
          emitterRoot.add(emitterBoundary)

          const frame = resolveFacePlacementFrame(
            scene,
            emitterFaceIds,
          )
          const emitterBounds =
            clippedEmitter.surfaceGeometry.boundingBox
          if (frame && emitterBounds && !emitter.aim?.enabled) {
            let directionNormal = new Vector3(...frame.normal)
            if (roiPointTransform) {
              const transformedCenter = roiPointTransform(
                componentId,
                frame.center,
              )
              const transformedNormalEnd = roiPointTransform(
                componentId,
                [
                  frame.center[0] + frame.normal[0],
                  frame.center[1] + frame.normal[1],
                  frame.center[2] + frame.normal[2],
                ],
              )
              directionNormal = new Vector3(
                transformedNormalEnd[0] - transformedCenter[0],
                transformedNormalEnd[1] - transformedCenter[1],
                transformedNormalEnd[2] - transformedCenter[2],
              ).normalize()
            }
            directionNormal.multiplyScalar(
              emitter.normal_flip ? -1 : 1,
            )
            addEmitterDirectionArrows(
              emitterRoot,
              emitterRoot.name,
              emitterBounds.getCenter(new Vector3()),
              directionNormal,
              MathUtils.clamp(
                Math.min(frame.width, frame.height) * 0.22,
                3,
                22,
              ),
              emitterDirectionColor,
              emitter.emission_direction === 'both',
            )
            emitterRoot.traverse((child) => {
              child.renderOrder = Math.max(child.renderOrder, 97)
            })
          }

          clippedEmitter.capGeometry?.dispose()
          clippedEmitter.surfaceGeometry.dispose()
          clippedEmitter.capEdgeGeometry?.dispose()
          clippedEmitter.featureEdgeGeometry?.dispose()
          runtime.placementRoot.add(emitterRoot)
        }
      }
    }

    const emitterFaceIdsByComponent = groupFaceIdsByComponent(
      enabledFaceEmitters.flatMap((emitter) => emitter.face_indices),
    )
    const selectedFaceIdsByComponent =
      groupFaceIdsByComponent(selectionHighlight.faceIds)
    const roiFaceIdsByComponent = groupFaceIdsByComponent(roiFaceIds)
    const denseScene = scene.mesh.face_component_ids.length >= 1_000_000
    for (const [componentId, node] of runtime.nodes) {
      const isEditing = editingComponentId === componentId
      const isSelected = selectionHighlight.componentIds.includes(componentId)
      const isUnavailable =
        hiddenComponentIds.includes(componentId) ||
        deletedComponentIds.includes(componentId)
      node.group.visible = !isUnavailable
      applyComponentTransform(node, transformRules)
      if (!node.wireframeFill) {
        node.wireframeFill = new Mesh(
          node.surface.geometry.clone(),
          new MeshBasicMaterial({
            color: 0x263b4d,
            transparent: true,
            opacity: wireframeSurfaceOpacity,
            side: DoubleSide,
            depthTest: true,
            depthWrite: true,
            toneMapped: false,
          }),
        )
        node.wireframeFill.name = `component-wirefill-${componentId}`
        node.wireframeFill.renderOrder = node.depthPriority
        node.group.add(node.wireframeFill)
      }
      if (!node.hiddenEdges) {
        node.hiddenEdges = new LineSegments(
          node.edges.geometry.clone(),
          new LineBasicMaterial({
            color: 0x8aa4b8,
            transparent: true,
            opacity: 0.16,
            depthTest: false,
            depthWrite: false,
          }),
        )
        node.hiddenEdges.name = `component-hidden-edges-${componentId}`
        node.hiddenEdges.renderOrder = 80 + node.depthPriority
        node.group.add(node.hiddenEdges)
      }

      const partAssignment = materialAssignments.find(
        (assignment) =>
          assignment.enabled &&
          assignment.componentId === componentId &&
          assignment.targetType === 'part',
      )
      const authoredColor = resolveComponentColor(
        node.component,
        scene.components.indexOf(node.component),
      )
      const customColor = componentColorOverrides[componentId]
      const displayBaseColor = customColor
        ? Number.parseInt(customColor.slice(1), 16)
        : authoredColor
      const style = viewerMaterialStyle(partAssignment, displayBaseColor)
      const displayColor = style.color.clone()
      const highlightColor = selectedComponentEdgeColor
      const showHighlightedEdges =
        isSelected &&
        !(isEditing && editingComponentMode === 'material')
      const hasFaceColors = applyFaceDisplayColors(node.surface.geometry, faceDisplayColors, displayColor)
      setDisplayVertexColors(node.surface.material, hasFaceColors && !showHighlightedEdges)
      // Reuse the existing CAD surface for whole-component selection. A
      // second multi-million-triangle overlay made large models react very
      // slowly to every click.
      node.surface.material.color.set(
        showHighlightedEdges ? selectedComponentSurfaceColor : hasFaceColors ? 0xffffff : displayColor,
      )
      node.surface.material.emissive.set(
        showHighlightedEdges ? 0x8a2d00 : 0x000000,
      )
      node.surface.material.emissiveIntensity = showHighlightedEdges
        ? 0.28
        : 0
      node.surface.material.metalness = style.metalness
      node.surface.material.roughness = style.roughness
      const isWireframe = renderMode === 'Wireframe'
      const isTransparentSurface = !isWireframe && surfaceOpacity < 1
      if (
        node.surface.material.transparent !== isTransparentSurface
      ) {
        node.surface.material.transparent = isTransparentSurface
        node.surface.material.needsUpdate = true
      }
      node.surface.material.opacity = surfaceOpacity
      node.surface.material.depthWrite = !isTransparentSurface
      node.surface.material.polygonOffsetFactor = 0
      node.surface.material.polygonOffsetUnits = 0
      node.surface.visible = !isWireframe
      node.wireframeFill.visible = isWireframe
      const hasWireColors = applyFaceDisplayColors(node.wireframeFill.geometry, faceDisplayColors, displayColor)
      setDisplayVertexColors(node.wireframeFill.material, hasWireColors && !isSelected)
      node.wireframeFill.material.color.set(
        isSelected ? selectedComponentSurfaceColor : hasWireColors ? 0xffffff : 0x263b4d,
      )
      node.wireframeFill.material.opacity = isSelected
        ? selectedWireframeSurfaceOpacity
        : wireframeSurfaceOpacity
      node.hiddenEdges.visible = isWireframe
      node.hiddenEdges.material.opacity = 0.16
      node.edges.visible = renderMode !== 'Surface'
      node.edges.material.color.set(
        showHighlightedEdges
          ? highlightColor
          : isWireframe
            ? wireframeEdgeColor
            : surfaceEdgeColor,
      )
      node.edges.material.opacity = showHighlightedEdges
        ? 1
        : isWireframe
          ? 0.82
          : denseScene
            ? 0.52
            : 0.82

      clearGroup(node.emitterOverlayRoot)
      clearGroup(node.materialOverlayRoot)
      clearGroup(node.roiOverlayRoot)
      clearGroup(node.selectionOverlayRoot)
      clearGroup(node.transformOverlayRoot)
      node.materialOverlayRoot.visible = renderMode !== 'Wireframe'

      const componentEmitterFaceIds =
        emitterFaceIdsByComponent.get(componentId) ?? []
      if (componentEmitterFaceIds.length > 0) {
        const bundle = createFaceGeometry(
          scene,
          componentEmitterFaceIds,
          node.center,
        )
        if (bundle.faceIds.length > 0) {
          const overlay = new Mesh(
            bundle.geometry,
            new MeshStandardMaterial({
              color: emitterOverlayColor,
              emissive: 0x7c2d12,
              emissiveIntensity: 0.42,
              roughness: 0.5,
              side: DoubleSide,
              transparent: true,
              opacity: renderMode === 'Wireframe' ? 0.16 : 0.54,
              depthTest: true,
              depthWrite: false,
              polygonOffset: true,
              polygonOffsetFactor: -3,
              polygonOffsetUnits: -3,
            }),
          )
          overlay.name = `emitter-highlight-${componentId}`
          overlay.renderOrder = 8
          node.emitterOverlayRoot.add(overlay)
        } else {
          bundle.geometry.dispose()
        }
      }
      for (const { emitter, faceIdsByComponent } of enabledFaceEmitterSets) {
        const emitterFaceIds = faceIdsByComponent.get(componentId) ?? []
        const frame = resolveFacePlacementFrame(scene, emitterFaceIds)
        if (!frame) continue
        const normal = new Vector3(...frame.normal).multiplyScalar(
          emitter.normal_flip ? -1 : 1,
        )
        const localCenter = new Vector3(
          frame.center[0] - node.center.x,
          frame.center[1] - node.center.y,
          frame.center[2] - node.center.z,
        )
        const reference = new Group()
        reference.name = `emitter-face-reference-${emitter.emitter_id}-${componentId}`
        const boundary = createFacePatchBoundary(
          scene,
          emitterFaceIds,
          node.center,
          new Vector3(...frame.normal),
          false,
        )
        if (boundary) reference.add(boundary)
        if (!emitter.aim?.enabled) {
          addEmitterDirectionArrows(
            reference,
            reference.name,
            localCenter,
            normal,
            MathUtils.clamp(
              Math.min(frame.width, frame.height) * 0.18,
              2,
              18,
            ),
            emitterDirectionColor,
            emitter.emission_direction === 'both',
          )
        }
        node.emitterOverlayRoot.add(reference)
      }
      for (const emitter of enabledBodyEmitters) {
        if (
          emitter.aim?.enabled ||
          !emitter.source_component_ids?.includes(componentId)
        ) continue
        const reference = new Group()
        reference.name = `emitter-body-reference-${emitter.emitter_id}-${componentId}`
        for (const frame of bodyEmitterDirectionFrames(scene, node.component)) {
          const normal = new Vector3(...frame.normal).multiplyScalar(
            emitter.normal_flip ? -1 : 1,
          )
          addEmitterDirectionArrows(
            reference,
            reference.name,
            new Vector3(
              frame.center[0] - node.center.x,
              frame.center[1] - node.center.y,
              frame.center[2] - node.center.z,
            ),
            normal,
            frame.arrowLength,
            emitterDirectionColor,
            emitter.emission_direction === 'both',
          )
        }
        node.emitterOverlayRoot.add(reference)
      }

      const componentSelectedFaceIds =
        selectedFaceIdsByComponent.get(componentId) ?? []
      if (componentSelectedFaceIds.length > 0) {
        const isEmitterSurfaceDraft = emitterFaceSelectionArmed
        const isMaterialSurfaceDraft = materialFacePickArmed
        const isDatumSurfaceDraft = datumFacePickArmed
        const bundle = createFaceGeometry(
          scene,
          componentSelectedFaceIds,
          node.center,
        )
        if (bundle.faceIds.length > 0) {
          const overlay = new Mesh(
            bundle.geometry,
            new MeshBasicMaterial({
              color: isDatumSurfaceDraft
                ? selectedComponentSurfaceColor
                : isMaterialSurfaceDraft
                ? selectedMaterialFaceHighlightColor
                : isEmitterSurfaceDraft
                  ? selectedFaceHighlightColorArmed
                  : selectedFaceHighlightColorEditing,
              side: DoubleSide,
              transparent: true,
              opacity: isDatumSurfaceDraft
                ? 0.76
                : isMaterialSurfaceDraft
                ? 0.72
                : isEmitterSurfaceDraft
                  ? 0.94
                  : 0.86,
              depthTest: true,
              depthWrite: false,
              polygonOffset: true,
              polygonOffsetFactor: -6,
              polygonOffsetUnits: -6,
              toneMapped: false,
            }),
          )
          overlay.name = `selected-face-highlight-${componentId}`
          // Draw after the base CAD surface so the exact selected face is
          // immediately distinguishable.
          overlay.renderOrder = isEmitterSurfaceDraft ? 94 : 92
          node.selectionOverlayRoot.add(overlay)

          const frame = resolveFacePlacementFrame(
            scene,
            componentSelectedFaceIds,
          )

          if (!isEmitterSurfaceDraft && frame) {
            // A crisp outline around exactly the selected patch - without
            // this, a selection that happens to cover an entire visible
            // surface reads as a flat color change with no distinguishable
            // boundary, easy to mistake for "the whole part changed" rather
            // than "this specific face is selected".
            const outlineBoundary = createFacePatchBoundary(
              scene,
              componentSelectedFaceIds,
              node.center,
              new Vector3(...frame.normal),
              false,
            )
            if (outlineBoundary) {
              outlineBoundary.name = `selected-face-outline-${componentId}`
              outlineBoundary.material.color.set(
                isDatumSurfaceDraft || isMaterialSurfaceDraft
                  ? 0xffb347
                  : 0xffffff,
              )
              outlineBoundary.material.depthTest = true
              outlineBoundary.renderOrder = 93
              node.selectionOverlayRoot.add(outlineBoundary)
            }
          }

          if (isEmitterSurfaceDraft) {
            if (frame) {
              const normal = new Vector3(...frame.normal)
              const boundary = createFacePatchBoundary(
                scene,
                componentSelectedFaceIds,
                node.center,
                normal,
              )
              if (boundary) {
                boundary.name = `selected-emitter-boundary-${componentId}`
                boundary.renderOrder = 95
                node.selectionOverlayRoot.add(boundary)
              }
              const localCenter = new Vector3(
                frame.center[0] - node.center.x,
                frame.center[1] - node.center.y,
                frame.center[2] - node.center.z,
              )
              const direction = createDirectionArrow(
                `selected-emitter-direction-${componentId}`,
                localCenter,
                normal,
                MathUtils.clamp(
                  Math.min(frame.width, frame.height) * 0.18,
                  2,
                  18,
                ),
                emitterDirectionColor,
              )
              direction.traverse((child) => {
                child.renderOrder = Math.max(child.renderOrder, 96)
              })
              node.selectionOverlayRoot.add(direction)
            }
          }
        } else {
          bundle.geometry.dispose()
        }
      }

      const componentRoiFaceIds =
        roiFaceIdsByComponent.get(componentId) ?? []
      // During ROI View the Full View PIP uses the exact clipped geometry
      // built above. Do not also paint the intersecting source triangles,
      // which can protrude well beyond the requested ROI box.
      if (componentRoiFaceIds.length > 0 && !showRoiPreview) {
        const bundle = createFaceGeometry(
          scene,
          componentRoiFaceIds,
          node.center,
        )
        if (bundle.faceIds.length > 0) {
          const overlay = new Mesh(
            bundle.geometry,
            new MeshStandardMaterial({
              color: 0xff8a00,
              emissive: 0x9a3412,
              emissiveIntensity: 0.72,
              roughness: 0.58,
              side: DoubleSide,
              transparent: true,
              opacity: renderMode === 'Wireframe' ? 0.86 : 0.72,
              depthWrite: false,
              polygonOffset: true,
              polygonOffsetFactor: -2,
              polygonOffsetUnits: -2,
            }),
          )
          overlay.name = `roi-highlight-${componentId}`
          overlay.renderOrder = 5
          node.roiOverlayRoot.add(overlay)
        } else {
          bundle.geometry.dispose()
        }
      }

      const faceAssignments = materialAssignments.filter(
        (assignment) =>
          assignment.enabled &&
          assignment.componentId === componentId &&
          assignment.targetType === 'faces' &&
          assignment.faceIds.length > 0,
      )
      for (const assignment of faceAssignments) {
        const bundle = createFaceGeometry(
          scene,
          assignment.faceIds,
          node.center,
        )
        if (bundle.faceIds.length === 0) {
          bundle.geometry.dispose()
          continue
        }
        const overlay = new Mesh(
          bundle.geometry,
          faceOverlayMaterial(
            viewerMaterialStyle(assignment, displayBaseColor),
            Math.min(0.96, surfaceOpacity),
          ),
        )
        overlay.renderOrder = 2
        if (applyFaceDisplayColors(bundle.geometry, faceDisplayColors, style.color)) {
          overlay.material.color.set(0xffffff)
          setDisplayVertexColors(overlay.material, true)
        }
        node.materialOverlayRoot.add(overlay)
      }

      const faceTransformRules = transformRules.filter(
        (rule) =>
          rule.enabled &&
          rule.componentId === componentId &&
          rule.targetType === 'faces' &&
          rule.faceIds.length > 0,
      )
      for (const rule of faceTransformRules) {
        const bundle = createFaceGeometry(scene, rule.faceIds, node.center)
        if (bundle.faceIds.length === 0) {
          bundle.geometry.dispose()
          continue
        }
        const overlay = new Mesh(
          bundle.geometry,
          new MeshStandardMaterial({
            color: 0xf59e0b,
            emissive: 0x78350f,
            emissiveIntensity: 0.35,
            roughness: 0.58,
            side: DoubleSide,
            transparent: true,
            opacity: 0.72,
            depthWrite: false,
          }),
        )
        {
          const rotation = new Euler(
            MathUtils.degToRad(rule.tilt.x),
            MathUtils.degToRad(rule.tilt.y),
            MathUtils.degToRad(rule.tilt.z),
          )
          const pivot = resolveTransformPivot(rule, node.center)
          const move = new Vector3(rule.move.x, rule.move.y, rule.move.z)
          overlay.rotation.copy(rotation)
          overlay.position.copy(
            pivotAdjustedPosition(node.center, pivot, move, rotation),
          )
        }
        overlay.renderOrder = 3
        node.transformOverlayRoot.add(overlay)
      }
    }
    // CAD visibility is a display-only switch. Keep the scene and ray
    // overlay mounted so stored paths remain available while the model is
    // hidden from the Import CAD List.
    if (!cadModelVisible) {
      runtime.modelRoot.visible = false
      runtime.roiPreviewRoot.visible = false
      runtime.roiBoundsMarker.visible = false
    }
    if (runtime.roiPreviewRoot.visible) {
      runtime.pipLastRenderTime = 0
    }
    for (const object of runtime.placementRoot.children) {
      if (object.userData.rayObjectKind === 'emitter') clipEmitterDisplayToRoi(object, activePlacementClipBoxes)
    }
    applyRayObjectOcclusion(runtime.placementRoot)
    for (const node of runtime.nodes.values()) {
      applyRayObjectOcclusion(node.emitterOverlayRoot)
      if (emitterFaceSelectionArmed) applyRayObjectOcclusion(node.selectionOverlayRoot)
    }
    // Placement and CAD face overlays are recreated by this effect. Apply the
    // current shared plane after construction, even when Section itself did not change.
    for (const root of [runtime.modelRoot, runtime.roiPreviewRoot, runtime.roiSelectionRoot, runtime.placementRoot]) {
      setObjectClippingPlane(root, sectionView.enabled ? sectionClippingPlaneRef.current : null)
    }
    onCameraFrameChangeRef.current?.(viewerCameraFrame(runtime))
  }, [
    deletedComponentIds,
    datumFacePickArmed,
    emitterFaceSelectionArmed,
    emitterSelectionTarget,
    emitters,
    editingComponentId,
    editingComponentMode,
    hiddenComponentIds,
    materialFacePickArmed,
    materialAssignments,
    componentColorOverrides,
    faceDisplayColors,
    leakPreviewSourceComponentIds,
    leakPreviewSourceMode,
    placementPreviewEmitter,
    placementPreviewReceiver,
    renderMode,
    roiBoxSelectionArmed,
    roiFaceIds,
    roiScopes,
    receivers,
    scene,
    selectedComponentIds,
    selectedFaceIds,
    selectionKind,
    sectionView.enabled,
    surfaceOpacity,
    transformRules,
    cadModelVisible,
    onStatusMessage,
  ])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    const clippingRoots = [
      runtime.modelRoot,
      runtime.roiPreviewRoot,
      runtime.roiSelectionRoot,
      runtime.roiBoundsMarker,
      runtime.receiverHeatmapRoot,
      runtime.rayPathRoot,
      runtime.placementRoot,
      runtime.blockerRoot,
    ]
    const sharedClippingPlane = sectionClippingPlaneRef.current
    if (!sectionView.enabled) {
      for (const root of clippingRoots) setObjectClippingPlane(root, null)
      sectionBoundsRef.current = null
      setSectionAxisRangeMm(null)
      clearGroup(runtime.sectionRoot)
      return
    }

    const visibleCadRoot = runtime.roiPreviewRoot.visible
      ? runtime.roiPreviewRoot
      : runtime.modelRoot
    visibleCadRoot.updateMatrixWorld(true)
    const bounds = new Box3().setFromObject(visibleCadRoot)
    sectionBoundsRef.current = bounds.clone()
    const currentSection = sectionViewRef.current
    const nextAxisRange = viewerSectionAxisRange(
      bounds,
      currentSection.axis,
    )
    setSectionAxisRangeMm((current) =>
      current?.minMm === nextAxisRange?.minMm &&
      current?.maxMm === nextAxisRange?.maxMm
        ? current
        : nextAxisRange,
    )
    const definition = viewerSectionPlane(
      bounds,
      viewerSectionAxisNormal(currentSection.axis),
      currentSection.offsetRatio,
      currentSection.reverse,
    )
    if (!definition) return

    sharedClippingPlane.copy(definition.plane)

    for (const root of clippingRoots) {
      setObjectClippingPlane(root, sharedClippingPlane)
    }

  }, [
    componentColorOverrides,
    faceDisplayColors,
    materialAssignments,
    renderMode,
    roiFaceIds,
    roiScopes,
    sectionView.axis,
    sectionView.enabled,
    selectedComponentIds,
    selectedFaceIds,
    surfaceOpacity,
    transformRules,
  ])

  useEffect(() => {
    const runtime = runtimeRef.current
    const bounds = sectionBoundsRef.current
    if (!runtime || !bounds || !sectionView.enabled) return
    const definition = viewerSectionPlane(
      bounds,
      viewerSectionAxisNormal(sectionView.axis),
      sectionView.offsetRatio,
      sectionView.reverse,
    )
    if (!definition) return

    // The Plane object is shared by every CAD material. Mutating only its
    // equation updates the clipping uniform without traversing millions of
    // meshes or forcing shader recompilation while the slider is moving.
    sectionClippingPlaneRef.current.copy(definition.plane)
  }, [
    sectionView.axis,
    sectionView.enabled,
    sectionView.offsetRatio,
    sectionView.reverse,
  ])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    syncBlockerSectionCaps(runtime.blockerSectionRoot,runtime.blockerRoot,sectionView.enabled ? sectionClippingPlaneRef.current : null)
  }, [leakPreviewBlockers, leakPreviewBlockersVisible, selectedBlocker, sectionView.axis, sectionView.enabled, sectionView.offsetRatio, sectionView.reverse, scene, transformRules, roiScopes, hiddenComponentIds, deletedComponentIds, componentColorOverrides, faceDisplayColors, materialAssignments, renderMode, roiFaceIds, selectedComponentIds, selectedFaceIds, surfaceOpacity])

  useEffect(() => {
    const runtime = runtimeRef.current
    const bounds = sectionBoundsRef.current
    sectionCapRequestRef.current?.abort()
    if (!runtime || !bounds || !sectionView.enabled) return
    clearGroup(runtime.sectionRoot)
    runtime.sectionRoot.visible = false

    const definition = viewerSectionPlane(
      bounds,
      viewerSectionAxisNormal(sectionView.axis),
      sectionView.offsetRatio,
      sectionView.reverse,
    )
    if (!definition) return
    const controller = new AbortController()
    sectionCapRequestRef.current = controller
    const timer = window.setTimeout(() => {
      const axisIndex = sectionView.axis === 'x' ? 0 : sectionView.axis === 'y' ? 1 : 2
      void apiClient
        .getSectionCap(
          {
            scene_token: scene.metadata.scene_token,
            axis: sectionView.axis,
            position: definition.center.getComponent(axisIndex),
            hidden_component_ids: [
              ...new Set([...hiddenComponentIds, ...deletedComponentIds]),
            ],
            transform_rules: transformRules.map((rule) => {
              if (rule.pivot) return rule
              const component = scene.components.find(
                (candidate) => candidate.component_id === rule.componentId,
              )
              if (!component) return rule
              return {
                ...rule,
                pivot: {
                  x: (component.bbox_min[0] + component.bbox_max[0]) * 0.5,
                  y: (component.bbox_min[1] + component.bbox_max[1]) * 0.5,
                  z: (component.bbox_min[2] + component.bbox_max[2]) * 0.5,
                },
              }
            }),
          },
          { signal: controller.signal },
        )
        .then((response) => {
          if (controller.signal.aborted || runtimeRef.current !== runtime) return
          clearGroup(runtime.sectionRoot)
          addSectionCapGeometry(
            runtime.sectionRoot,
            response,
            sectionView.axis,
            roiScopes.flatMap((scope) =>
              scope.active && scope.clipBox ? [scope.clipBox] : [],
            ),
            scene.components,
            componentColorOverridesRef.current,
          )
          runtime.sectionRoot.visible = true
          if (response.open_chain_count > 0) {
            onStatusMessage(
              `Section Cap · 열린 교차선 ${response.open_chain_count}개 제외`,
            )
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          runtime.sectionRoot.visible = false
          onStatusMessage(
            `Section Cap 생성 실패 · ${error instanceof Error ? error.message : String(error)}`,
          )
        })
    }, 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [
    deletedComponentIds,
    hiddenComponentIds,
    onStatusMessage,
    roiScopes,
    scene.metadata.scene_token,
    scene.components,
    sectionView.axis,
    sectionView.enabled,
    sectionView.offsetRatio,
    sectionView.reverse,
    transformRules,
  ])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    runtime.sectionRoot.traverse((object) => {
      if (!(object instanceof Mesh)) return
      if (!object.name.startsWith('viewer-section-cap-component-')) return
      if (!(object.material instanceof MeshBasicMaterial)) return
      const rawComponentId = object.userData.componentId as number | null
      object.material.color.copy(
        sectionCapDisplayColor(
          rawComponentId,
          scene.components,
          componentColorOverrides,
        ),
      )
    })
  }, [componentColorOverrides, scene.components])

  useEffect(
    () => () => {
      if (sectionSliderFrameRef.current !== null) {
        window.cancelAnimationFrame(sectionSliderFrameRef.current)
      }
      sectionCapRequestRef.current?.abort()
    },
    [],
  )

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    clearGroup(runtime.receiverHeatmapRoot)
    if (!rayTraceResult || receiverHeatmap3dMode === 'off') return

    const grids = new Map(
      rayTraceResult.receiver_grids.map((grid) => [grid.receiver_id, grid]),
    )
    const commonPeak = receiverHeatmap3dCommonPeak(rayTraceResult)
    const workspaceReceivers = new Map(
      receivers.map((receiver) => [receiver.receiver_id, receiver]),
    )
    let displayedCount = 0
    let outdatedCount = 0
    for (const receiver of rayTraceResult.receivers) {
      const workspaceReceiver = workspaceReceivers.get(receiver.receiver_id)
      if (receiver.enabled === false || !workspaceReceiver?.enabled) {
        continue
      }
      const grid = grids.get(receiver.receiver_id)
      if (!grid) continue
      if (workspaceReceiver && receiverHeatmapGridChanged(receiver, workspaceReceiver)) {
        outdatedCount += 1
        continue
      }
      const luminanceMultiplier =
        receiverHeatmap3dBasis === 'cone'
          ? receiverConeLuminanceMultiplier(receiver.acceptance_angle_deg)
          : 1
      const surfaceValues = receiverGridLuminanceValues(
        grid,
        rayTraceResult.config.k_abs,
        rayTraceResult.config.k_brdf,
      )
      const localPeak = surfaceValues.reduce(
        (peak, value) => Math.max(peak, value),
        0,
      )
      const scale =
        receiverHeatmap3dScaleMode === 'customize'
          ? {
              minNit: receiverHeatmap3dCustomMinNit,
              maxNit: receiverHeatmap3dCustomMaxNit,
            }
          : {
              minNit: 0,
              maxNit: Math.max(
                receiverHeatmap3dScaleMode === 'compare'
                  ? commonPeak
                  : localPeak,
                1e-12,
              ),
            }
      const overlay = createReceiverHeatmapOverlay(
        receiver,
        grid,
        rayTraceResult,
        scale,
        receiverHeatmap3dMode,
        receiverHeatmap3dOpacity,
        receiverHeatmap3dInterpolation,
        luminanceMultiplier,
        receiverHeatmap3dColorMode,
        sectionView.enabled ? sectionClippingPlaneRef.current : null,
      )
      if (!overlay) continue
      runtime.receiverHeatmapRoot.add(overlay)
      displayedCount += 1
    }
    onStatusMessage(
      `Receiver Heatmap 3D · ${displayedCount}/${rayTraceResult.receiver_grids.length} displayed${outdatedCount ? ` · ${outdatedCount}개 재해석 필요` : ''}`,
    )
  }, [
    onStatusMessage,
    rayTraceResult,
    receiverHeatmap3dCustomMaxNit,
    receiverHeatmap3dCustomMinNit,
    receiverHeatmap3dBasis,
    receiverHeatmap3dColorMode,
    receiverHeatmap3dInterpolation,
    receiverHeatmap3dMode,
    receiverHeatmap3dOpacity,
    receiverHeatmap3dScaleMode,
    receivers,
    sectionView.enabled,
  ])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime) return
    // A completed trace may arrive while a dense-scene interaction is still
    // using the temporary low-resolution render target. Always restore the
    // native pixel ratio before adding stored Ray paths so the CAD surface
    // does not remain visibly soft after tracing.
    runtime.restoreRenderQuality?.()
    clearGroup(runtime.rayPathRoot)
    if (!rayTraceResult && !highlightedRayTraceResult) return

    const visualization = buildRayPathVisualization(
      rayTraceResult?.stored_paths ?? [],
      rayPathDisplayFilters,
      rayPathDisplayLimit,
    )
    for (const filter of rayPathFilterOrder) {
      const segments = visualization.groups[filter]
      if (segments.length === 0) continue
      const positions = new Float32Array(segments.length * 6)
      let offset = 0
      for (const [start, end] of segments) {
        positions.set(start, offset)
        positions.set(end, offset + 3)
        offset += 6
      }
      const geometry = new BufferGeometry()
      geometry.setAttribute(
        'position',
        new Float32BufferAttribute(positions, 3),
      )
      const style = rayPathStyles[filter]
      const lines = new LineSegments(
        geometry,
        new LineBasicMaterial({
          color: style.color,
          transparent: true,
          opacity: style.opacity,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
          clippingPlanes: sectionView.enabled
            ? [sectionClippingPlaneRef.current]
            : null,
        }),
      )
      lines.name = `ray-path-${filter}`
      lines.renderOrder = 84
      runtime.rayPathRoot.add(lines)
    }
    const selectedResult = highlightedRayTraceResult ?? rayTraceResult
    if (
      selectedResult && highlightedRayPathSelection?.runId === selectedResult.run_id &&
      highlightedRayPathSelection.pathIndices.length > 0
    ) {
      const positions: number[] = []
      for (const pathIndex of highlightedRayPathSelection.pathIndices) {
        const path = selectedResult.stored_paths[pathIndex]
        if (!path || path.length < 2) continue
        for (let index = 1; index < path.length; index += 1) {
          positions.push(...path[index - 1].point, ...path[index].point)
        }
      }
      if (positions.length > 0) {
        const geometry = new BufferGeometry()
        geometry.setAttribute(
          'position',
          new Float32BufferAttribute(positions, 3),
        )
        const lines = new LineSegments(
          geometry,
          new LineBasicMaterial({
            color: 0xff7a00,
            transparent: false,
            opacity: 1,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
            clippingPlanes: sectionView.enabled
              ? [sectionClippingPlaneRef.current]
              : null,
          }),
        )
        lines.name = 'ray-path-highlighted-sequence'
        lines.renderOrder = 260
        runtime.rayPathRoot.add(lines)
      }
    }
    onStatusMessage(
      `Ray paths · ${visualization.renderedPathCount}/${visualization.visiblePathCount} displayed · ${visualization.totalPathCount} stored`,
    )
  }, [highlightedRayPathSelection, highlightedRayTraceResult, onStatusMessage, rayPathDisplayFilters, rayPathDisplayLimit, rayTraceResult, sectionView.enabled])

  const showFullViewPip =
    !roiBoxSelectionArmed &&
    roiScopes.some((scope) => scope.active && scope.clipBox)
  const sectionPositionMm = sectionAxisRangeMm
    ? viewerSectionPositionMm(sectionAxisRangeMm, sectionView.offsetRatio)
    : 0

  const setSectionOffsetRatio = (offsetRatio: number) => {
    const clamped = Math.max(-1, Math.min(1, offsetRatio))
    sectionSliderValueRef.current = clamped
    if (sectionSliderFrameRef.current !== null) {
      window.cancelAnimationFrame(sectionSliderFrameRef.current)
      sectionSliderFrameRef.current = null
    }
    setSectionView((current) => ({ ...current, offsetRatio: clamped }))
  }

  return (
    <div
      className="absolute inset-0 overflow-hidden rounded-[inherit]"
      data-testid="three-viewer"
    >
      <canvas
        ref={canvasRef}
        className={`absolute inset-0 size-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset ${
          roiBoxSelectionArmed || blockerAreaSelectionId ? 'cursor-crosshair' : ''
        } ${
          emitterFaceSelectionArmed ? 'cursor-crosshair' : ''
        } ${materialFacePickArmed ? 'cursor-crosshair' : ''} ${
          pivotPickArmed ? 'cursor-crosshair' : ''
        } ${datumFacePickArmed ? 'cursor-crosshair' : ''}`}
        aria-label="Interactive 3D CAD viewer"
        aria-describedby="three-viewer-controls"
        data-scene-token={scene.metadata.scene_token}
        tabIndex={0}
      />
      {boxDrag ? (
        <div
          data-testid="roi-box-selection"
          className={`pointer-events-none absolute z-20 border shadow-[0_0_0_1px_rgba(249,115,22,0.25)] ${
            blockerAreaSelectionId
              ? 'border-orange-500 bg-orange-400/20'
              : emitterFaceSelectionArmed && !roiBoxSelectionArmed
                ? 'border-sky-500 bg-sky-400/20 shadow-[0_0_0_1px_rgba(14,165,233,0.25)]'
              : 'border-warning bg-warning/15'
          }`}
          style={{
            left: Math.min(boxDrag.startX, boxDrag.currentX),
            top: Math.min(boxDrag.startY, boxDrag.currentY),
            width: Math.abs(boxDrag.currentX - boxDrag.startX),
            height: Math.abs(boxDrag.currentY - boxDrag.startY),
          }}
        />
      ) : null}
      {sectionView.enabled ? (
        <div
          data-testid="viewer-section-controls"
          className="absolute top-3 right-3 z-30 flex items-center gap-2 rounded-lg border border-orange-300/70 bg-background/90 px-2.5 py-2 text-xs shadow-lg backdrop-blur"
        >
          <span className="whitespace-nowrap font-semibold text-orange-600 dark:text-orange-300">
            Section · H
          </span>
          <div
            aria-label="Section axis"
            className="flex overflow-hidden rounded border border-border bg-background"
          >
            {(['x', 'y', 'z'] as const).map((axis) => (
              <button
                key={axis}
                type="button"
                aria-label={`Section ${axis.toUpperCase()} axis`}
                aria-pressed={sectionView.axis === axis}
                title={`${axis.toUpperCase()} axis · ${
                  axis === 'x' ? 'YZ' : axis === 'y' ? 'ZX' : 'XY'
                } plane`}
                className={`min-w-8 px-2 py-1 font-semibold uppercase transition-colors ${
                  sectionView.axis === axis
                    ? 'bg-orange-500 text-white'
                    : 'text-muted-foreground hover:bg-muted'
                }`}
                onClick={() =>
                  setSectionView((current) => ({
                    ...current,
                    axis,
                    offsetRatio: 0,
                    reverse: false,
                  }))
                }
              >
                {axis}
              </button>
            ))}
          </div>
          <input
            aria-label="Section position"
            className="w-32 accent-orange-500"
            type="range"
            min={-100}
            max={100}
            step={1}
            value={Math.round(sectionView.offsetRatio * 100)}
            onPointerDown={() => {
              const runtime = runtimeRef.current
              if (runtime) runtime.sectionRoot.visible = false
            }}
            onPointerUp={() => {
              const runtime = runtimeRef.current
              if (runtime) runtime.sectionRoot.visible = true
            }}
            onPointerCancel={() => {
              const runtime = runtimeRef.current
              if (runtime) runtime.sectionRoot.visible = true
            }}
            onChange={(event) => {
              sectionSliderValueRef.current =
                Number(event.currentTarget.value) / 100
              if (sectionSliderFrameRef.current !== null) return
              sectionSliderFrameRef.current = window.requestAnimationFrame(
                () => {
                  sectionSliderFrameRef.current = null
                  const offsetRatio = sectionSliderValueRef.current
                  setSectionView((current) => ({
                    ...current,
                    offsetRatio,
                  }))
                },
              )
            }}
          />
          <label className="flex items-center gap-1 font-mono text-muted-foreground">
            <input
              aria-label="Section position percent"
              className="h-7 w-16 rounded border border-border bg-background px-1.5 text-right font-mono text-foreground"
              type="number"
              min={-100}
              max={100}
              step={0.1}
              value={Number((sectionView.offsetRatio * 100).toFixed(1))}
              onChange={(event) => {
                const percent = Number(event.currentTarget.value)
                if (Number.isFinite(percent)) {
                  setSectionOffsetRatio(percent / 100)
                }
              }}
            />
            %
          </label>
          <label className="flex items-center gap-1 font-mono text-muted-foreground">
            <input
              aria-label={`Section ${sectionView.axis.toUpperCase()} position millimeters`}
              className="h-7 w-20 rounded border border-border bg-background px-1.5 text-right font-mono text-foreground disabled:opacity-50"
              type="number"
              min={sectionAxisRangeMm?.minMm}
              max={sectionAxisRangeMm?.maxMm}
              step={0.1}
              disabled={!sectionAxisRangeMm}
              value={Number(sectionPositionMm.toFixed(3))}
              onChange={(event) => {
                if (!sectionAxisRangeMm) return
                const positionMm = Number(event.currentTarget.value)
                if (Number.isFinite(positionMm)) {
                  setSectionOffsetRatio(
                    viewerSectionOffsetRatio(
                      sectionAxisRangeMm,
                      positionMm,
                    ),
                  )
                }
              }}
            />
            mm
          </label>
          <button
            type="button"
            aria-pressed={sectionView.reverse}
            className={`rounded border px-2 py-1 font-medium transition-colors ${
              sectionView.reverse
                ? 'border-orange-400 bg-orange-500 text-white'
                : 'border-border bg-background text-muted-foreground hover:bg-muted'
            }`}
            onClick={() =>
              setSectionView((current) => ({
                ...current,
                reverse: !current.reverse,
              }))
            }
          >
            Reverse
          </button>
          <button
            type="button"
            className="rounded border border-border bg-background px-2 py-1 font-medium text-muted-foreground hover:bg-muted"
            onClick={() => toggleSectionViewRef.current()}
          >
            Close
          </button>
        </div>
      ) : null}
      {showFullViewPip ? (
        <FullViewPipFrame viewport={viewerViewport} size={fullViewPipSize} onSizeChange={changeFullViewPipSize}>
          <button
            type="button"
            className={`pointer-events-auto absolute top-1 right-1 rounded border px-1.5 py-0.5 text-xs font-semibold backdrop-blur transition-colors ${
              fullViewCameraSync
                ? 'border-sky-400/70 bg-sky-500/85 text-white'
                : 'border-border/80 bg-background/80 text-muted-foreground hover:bg-background'
            }`}
            aria-label="Sync Full View camera"
            aria-pressed={fullViewCameraSync}
            title="ROI View 회전·줌을 Full View와 동기화"
            onClick={(event) => {
              event.stopPropagation()
              const next = !fullViewCameraSyncRef.current
              fullViewCameraSyncRef.current = next
              fullViewSyncBaseMainDistanceRef.current = null
              fullViewSyncBasePipDistanceRef.current = null
              const runtime = runtimeRef.current
              if (runtime) {
                runtime.pipUserAdjusted = next
                // Explicitly switching sync OFF means "return to independent
                // Full View", so discard the last ROI-synced zoom/pan and
                // immediately fit the complete CAD again.
                if (!next) runtime.pipLastRenderTime = 0
              }
              setFullViewCameraSync(next)
              onStatusMessage(
                `Full View camera sync · ${next ? 'ON' : 'OFF'}`,
              )
            }}
          >
            {fullViewCameraSync ? 'ON' : 'OFF'}
          </button>
        </FullViewPipFrame>
      ) : null}
      <div
        id="three-viewer-controls"
        className="pointer-events-none absolute bottom-3 left-3 inline-flex items-center gap-2 rounded-lg border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground backdrop-blur"
      >
        {roiBoxSelectionArmed
          ? blockerAreaSelectionId ? 'Block 선택 중' : 'ROI mode · Left drag select · Wheel zoom · Right drag pan'
          : emitterFaceSelectionArmed
            ? emitterSelectionTarget === 'body'
              ? 'Emitter body mode · Click add · Shift + click remove · Left drag rotate'
              : 'Emitter surface mode · Click/Ctrl drag add · Shift click/drag remove · Left drag rotate'
            : 'Drag rotate · Wheel zoom · Right drag pan · Click face · Shift multi-select · H section'}
        <HelpTooltip label="뷰어 단축키 도움말" triggerClassName="pointer-events-auto">
          Block 만들기 중 왼쪽 드래그는 항상 영역을 그립니다. 먼저 CAD 면을 클릭하면 기준면을 고정하며, 바로 드래그하면 시작점의 면을 사용합니다. Ctrl+드래그도 같은 기능입니다. 회전은 F3을 사용합니다. 우클릭 이동과 휠 확대도 계속 사용할 수 있습니다.
          마우스 버튼 없이 F1을 누른 채 이동하면 PAN, F2는 ZOOM, F3는 ROTATE입니다.
          키를 떼면 종료합니다. F4는 현재 방향에서 가장 가까운 기본 뷰로 정렬합니다.
          뷰어 위에서는 입력칸에 포커스가 남아 있어도 F1~F4를 사용할 수 있으며 미니뷰 위에서는 미니뷰 카메라를 조작합니다. 선택 박스를 그리는 중에 단축키를 누르면 미완료 드래그만 취소하고 작업 모드는 유지합니다. F는 화면 맞춤, H는 Section이며 이름 등 문자 입력 중에는 F/H를 입력에 사용합니다.
          기존 마우스 버튼·휠 조작도 사용할 수 있습니다.
        </HelpTooltip>
      </div>
      {rendererError ? (
        <div className="absolute inset-0 flex items-center justify-center bg-background/85 p-6 text-center">
          <div>
            <div className="text-sm font-semibold text-destructive">
              Three.js Viewer unavailable
            </div>
            <p className="mt-2 max-w-sm text-xs leading-5 text-muted-foreground">
              {rendererError}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
