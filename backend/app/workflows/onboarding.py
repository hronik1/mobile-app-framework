import logging
from dataclasses import dataclass
from datetime import timedelta

from temporalio import activity, workflow
from temporalio.common import RetryPolicy

logger = logging.getLogger(__name__)

FOLLOW_UP_DELAY = timedelta(days=3)


@dataclass(frozen=True)
class OnboardUser:
    user_id: str


@dataclass(frozen=True)
class OnboardingStep:
    user_id: str
    name: str


@activity.defn
def send_onboarding_step(step: OnboardingStep) -> str:
    idempotency_key = f"{activity.info().workflow_id}:{step.name}"
    logger.info("onboarding step %s", idempotency_key)
    return idempotency_key


@workflow.defn(name="OnboardUser")
class OnboardUserWorkflow:
    @workflow.run
    async def run(self, user: OnboardUser) -> list[str]:
        welcome = await self._send(user, "welcome")
        await workflow.sleep(FOLLOW_UP_DELAY)
        return [welcome, await self._send(user, "follow_up")]

    async def _send(self, user: OnboardUser, name: str) -> str:
        return await workflow.execute_activity(
            send_onboarding_step,
            OnboardingStep(user.user_id, name),
            start_to_close_timeout=timedelta(seconds=30),
            retry_policy=RetryPolicy(
                initial_interval=timedelta(seconds=1), maximum_attempts=5
            ),
        )
