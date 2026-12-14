import {
  Cell, Table, Velr, VelrError, VelrQueryError, VelrErrorCategory, VelrErrorDetail,
  type CreateOptions, type Extension, type OpenOptions,
} from "../dist/index.js";
import { VelrWorker, VelrWorkerTable } from "../dist/worker/index.js";

// Public value construction remains available.
new Cell("int64", 42n);

// Creation options remain public after internal declarations are filtered.
const creationOptions: CreateOptions = { inlineEdgeProperties: ["weight"] };
const configured = Velr.create(null, creationOptions);
const selected: string[] = configured.inlineEdgeProperties();
void selected;
void VelrWorker.create(null, creationOptions);

const extension: Extension = { path: "/opt/velr/libvelr_gds.so", memoryLimitBytes: 64 * 1024 * 1024 };
const openOptions: OpenOptions = { extensions: [extension] };
Velr.open(null, openOptions).close();
Velr.openReadonly("graph.db", openOptions).close();
void VelrWorker.open(null, openOptions);
void VelrWorker.openReadonly("graph.db", openOptions);

// Factory-created handles must not expose native constructors or ownership hooks.
// @ts-expect-error Tables are returned by query methods.
new Table();
// @ts-expect-error Worker tables are returned by query methods.
new VelrWorkerTable();
// @ts-expect-error Raw native cells are not part of the application API.
Cell.fromRaw({});
// @ts-expect-error Parent ownership is internal to the driver.
Velr.open().registerChild({ close() {} });

// Constants retain literal types while diagnostic identifiers accept newer runtimes.
const constraint: "ConstraintVerificationFailed" = VelrErrorCategory.ConstraintVerificationFailed;
const connectedNode: "DeleteConnectedNode" = VelrErrorDetail.DeleteConnectedNode;
const futureCategory: VelrErrorCategory = "FutureCategory";
const futureDetail: VelrErrorDetail = "FutureDetail";
void [constraint, connectedNode, futureCategory, futureDetail];
// @ts-expect-error Identifier fields accept strings, not arbitrary host values.
const invalidCategory: VelrErrorCategory = 42;
// @ts-expect-error Exported constants are readonly.
VelrErrorDetail.DeleteConnectedNode = "changed";
// @ts-expect-error Unknown constant names are caught at compile time.
void VelrErrorCategory.SyntaxErorr;
void invalidCategory;

function reportFailure(error: unknown): void {
  if (error instanceof VelrQueryError) {
    const base: VelrError = error;
    const report: string = base.report;
    const explanation: string = error.explanation;
    const category: VelrErrorCategory | null = error.category;
    const detail: VelrErrorDetail | null = error.detail;
    void [report, explanation, category, detail];
  }
}
void reportFailure;
