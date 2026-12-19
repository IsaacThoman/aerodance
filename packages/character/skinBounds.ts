import { AttachedBindMode, Matrix4 } from 'three';
import type { Bone, Object3D, SkinnedMesh, Sphere } from 'three';

interface Part { mesh: SkinnedMesh; bone: Bone; bind: Matrix4; rest: Sphere; }

function isIdentityMatrix(matrix: Matrix4): boolean {
  const e = matrix.elements;
  return (
    e[0] === 1 && e[1] === 0 && e[2] === 0 && e[3] === 0 &&
    e[4] === 0 && e[5] === 1 && e[6] === 0 && e[7] === 0 &&
    e[8] === 0 && e[9] === 0 && e[10] === 1 && e[11] === 0 &&
    e[12] === 0 && e[13] === 0 && e[14] === 0 && e[15] === 1
  );
}

function isIdentityLocal(object: Object3D): boolean {
  if (object.matrixAutoUpdate) {
    return (
      object.position.x === 0 && object.position.y === 0 && object.position.z === 0 &&
      object.quaternion.x === 0 && object.quaternion.y === 0 && object.quaternion.z === 0 && object.quaternion.w === 1 &&
      object.scale.x === 1 && object.scale.y === 1 && object.scale.z === 1
    );
  }
  return isIdentityMatrix(object.matrix);
}

function isIdentityToModel(mesh: SkinnedMesh, model: Object3D): boolean {
  let current: Object3D | null = mesh;
  while (current && current !== model) {
    if (!current.matrixWorldAutoUpdate || !isIdentityLocal(current)) return false;
    current = current.parent;
  }
  return current === model;
}

/** Conservative maximum stretch, including shear; exact when the matrix's axes are orthogonal. */
function stretch(matrix: Matrix4): number {
  const e = matrix.elements;
  const xx = e[0] ** 2 + e[1] ** 2 + e[2] ** 2;
  const yy = e[4] ** 2 + e[5] ** 2 + e[6] ** 2;
  const zz = e[8] ** 2 + e[9] ** 2 + e[10] ** 2;
  const xy = Math.abs(e[0] * e[4] + e[1] * e[5] + e[2] * e[6]);
  const xz = Math.abs(e[0] * e[8] + e[1] * e[9] + e[2] * e[10]);
  const yz = Math.abs(e[4] * e[8] + e[5] * e[9] + e[6] * e[10]);
  // The largest absolute row sum bounds the largest eigenvalue of AᵀA.
  return Math.sqrt(Math.max(xx + xy + xz, yy + xy + yz, zz + xz + yz));
}

/**
 * Keeps each rigidly skinned part's bounding sphere on its bone. Three.js computes a skinned
 * mesh's sphere once, in whatever pose it first renders, and sorts blended meshes (the glass
 * gel writes no depth) and culls them by it, so without this the draw order of the body,
 * head, hands and feet never changes and the body paints over a hand held in front of it.
 * Call it after posing, once the bones' world matrices are current.
 */
export function createSkinBounds(model: Object3D): () => void {
  const parts: Part[] = [];
  model.traverse((object) => {
    const mesh = object as SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    const index = mesh.geometry.getAttribute('skinIndex'), weight = mesh.geometry.getAttribute('skinWeight');
    if (!index || !weight || index.count === 0) return;
    // Only parts bound wholly to one bone: a blended skin's sphere isn't a bone's point.
    const k = index.getX(0);
    for (let i = 0; i < index.count; i++) if (index.getX(i) !== k || weight.getX(i) !== 1) return;
    mesh.geometry.computeBoundingSphere();
    const sphere = mesh.geometry.boundingSphere!;
    const bind = new Matrix4().multiplyMatrices(mesh.skeleton.boneInverses[k], mesh.bindMatrix);
    mesh.boundingSphere = sphere.clone();
    parts.push({ mesh, bone: mesh.skeleton.bones[k], bind, rest: sphere.clone() });
  });
  const modelInverse = new Matrix4();
  const skin = new Matrix4();
  return () => {
    let hasModelInverse = false;
    for (let i = 0; i < parts.length; i++) {
      const { mesh, bone, bind, rest } = parts[i];
      if (!mesh.parent || !mesh.visible) continue;
      let inverse: Matrix4;
      if (
        mesh.bindMode === AttachedBindMode &&
        mesh.matrixWorldAutoUpdate &&
        mesh.children.length === 0 &&
        isIdentityToModel(mesh, model)
      ) {
        if (!hasModelInverse) {
          model.matrixWorldNeedsUpdate = true;
          model.updateWorldMatrix(true, false);
          modelInverse.copy(model.matrixWorld).invert();
          hasModelInverse = true;
        }
        mesh.matrixWorld.copy(model.matrixWorld);
        mesh.bindMatrixInverse.copy(modelInverse);
        mesh.matrixWorldNeedsUpdate = false;
        inverse = modelInverse;
      } else {
        // Posing updates the bones, not the meshes beside them, and an attached mesh's
        // bindMatrixInverse follows its world matrix only when that updates. Left to the render,
        // the first frame after the character is placed puts every sphere off by that placement,
        // and parts away from the middle get culled.
        mesh.parent.updateWorldMatrix(true, false);
        mesh.updateMatrixWorld(true);
        inverse = mesh.bindMatrixInverse;
      }
      // The full skin transform maps the geometry's rest sphere into current mesh space.
      skin.multiplyMatrices(inverse, bone.matrixWorld).multiply(bind);
      mesh.boundingSphere!.center.copy(rest.center).applyMatrix4(skin);
      mesh.boundingSphere!.radius = rest.radius * stretch(skin);
    }
  };
}
