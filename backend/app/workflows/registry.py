from temporalio.worker.workflow_sandbox import (
    SandboxedWorkflowRunner,
    SandboxRestrictions,
)

from app.workflows.onboarding import OnboardUserWorkflow, send_onboarding_step

WORKFLOWS: list[type] = [OnboardUserWorkflow]
ACTIVITIES = [send_onboarding_step]


def workflow_runner() -> SandboxedWorkflowRunner:
    return SandboxedWorkflowRunner(
        restrictions=SandboxRestrictions.default.with_passthrough_modules(
            "app.workflows.client"
        )
    )
