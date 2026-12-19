import type { Pose } from '../pose/choreography.ts';

// Display-only smoothing; the caller's landmarks and confidence are untouched.
export class LivePoseFilter {
  timeConstant: number;
  current: Pose | null = null;
  /** True while the smoothed pose is still catching up with the input. */
  settling = false;
  constructor(timeConstant=.12) { this.timeConstant=timeConstant; }
  reset() { this.current=null; this.settling=false; }
  update(pose: Pose | null, delta: number) {
    if(!pose) { this.reset(); return pose; }
    if(!this.current || this.current.playerId!==pose.playerId) {
      this.current={...pose,landmarks:pose.landmarks.map(p=>({...p}))};
      return this.current;
    }
    const alpha=1-Math.exp(-Math.max(0,delta)/this.timeConstant);
    let settling=false;
    const src=pose.landmarks, dst=this.current.landmarks;
    for(let i=0;i<src.length;i++) {
      const p=src[i], joint=dst[i];
      joint.x+=(p.x-joint.x)*alpha;
      joint.y+=(p.y-joint.y)*alpha;
      joint.z+=(p.z-joint.z)*alpha;
      if(!settling && (Math.abs(p.x-joint.x)>.0002 || Math.abs(p.y-joint.y)>.0002 || Math.abs(p.z-joint.z)>.0002)) settling=true;
      joint.confidence=p.confidence;
    }
    this.settling=settling;
    return this.current;
  }
}
