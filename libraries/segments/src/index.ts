export {
  compileSegment,
  updateMembership,
  workflowTrigger,
  preview,
  mayRun,
  isSegmentsError,
  SegmentsError,
  type Activity,
  type Candidate,
  type Change,
  type Evaluation,
  type Membership,
  type Segment,
  type SegmentOptions,
  type SegmentsErrorCode,
} from "./evaluate.ts";
export { postgresSegments, migrations, type ProjectionOptions } from "./projection.ts";
