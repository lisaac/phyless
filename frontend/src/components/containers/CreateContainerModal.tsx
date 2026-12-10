import { lazy, Show, Suspense, ErrorBoundary, type Component, type ComponentProps } from "solid-js";
import type { CreateContainerModal as ModalContent } from "./CreateContainerModalContent";
import { Modal } from "../shared/Modal";
import { t } from "../../i18n";

const Content = lazy(() => import("./CreateContainerModalContent").then((m) => ({ default: m.CreateContainerModal })));

// Load editors and converters only when a container configuration dialog opens.
export const CreateContainerModal: Component<ComponentProps<typeof ModalContent>> = (props) => (
  <Show when={props.open}>
    <ErrorBoundary fallback={(_, retry) => <Modal open onClose={props.onClose} title={t("container.loader.title")}><button onClick={retry}>{t("container.loader.retry")}</button></Modal>}>
      <Suspense fallback={<Modal open onClose={props.onClose} title={t("container.loader.title")}>{t("common.state.loading")}</Modal>}>
        <Content {...props} />
      </Suspense>
    </ErrorBoundary>
  </Show>
);
