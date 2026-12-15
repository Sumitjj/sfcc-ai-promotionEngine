import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from app.integrations.sfcc import wire as w
from app.integrations.sfcc.adapters import Promotions
from app.integrations.sfcc.errors import ScapiError


@dataclass(frozen=True)
class EvaluatedSearch:
    hits: tuple[w.Promotion, ...]
    site_total: int | None
    complete: bool


async def evaluate_search(
    repo: Promotions,
    search: w.Search,
    matches: Callable[[w.Promotion, bool], bool | None],
    *,
    detail_budget: int = 60,
    max_return: int = 5000,
    detail_needed: Callable[[w.Promotion], bool] | None = None,
    related: Callable[[w.Promotion], Awaitable[w.Promotion]] | None = None,
) -> EvaluatedSearch:
    snapshot = await repo.scan(search)
    if isinstance(search.query, w.MatchAll):
        site_total = snapshot.total
    else:
        # A filtered upstream total is not the site-wide count in the Explorer.
        try:
            site_total = (await repo.search(w.Search(limit=1))).total
        except ScapiError:
            site_total = None

    outcome: list[tuple[w.Promotion, bool | None]] = []
    pending: list[int] = []
    for promotion in snapshot.records:
        result = matches(promotion, False)
        if result is None or (
            result is True and detail_needed is not None and detail_needed(promotion)
        ):
            pending.append(len(outcome))
        outcome.append((promotion, result))

    async def enrich(index: int, slots: asyncio.Semaphore) -> None:
        hit, decision = outcome[index]
        try:
            async with slots:
                details = await repo.get(hit.id)
        except ScapiError:
            # A failed projection is partial even when membership was known.
            if decision is not True:
                outcome[index] = (hit, None)
            return
        # Details can replace incomplete search hits, but absent detail fields are not
        # evidence of a promotion switch or a known empty schedule/relationship.
        combined = w.Promotion.model_validate(
            {
                **hit.model_dump(exclude_unset=True),
                **details.model_dump(exclude_unset=True),
            }
        )
        if related is not None:
            async with slots:
                combined = await related(combined)
        outcome[index] = (combined, matches(combined, True))

    slots = asyncio.Semaphore(8)
    if pending:
        # Keep the query API under its chat deadline, even when individual detail calls retry.
        try:
            async with asyncio.timeout(12), asyncio.TaskGroup() as tasks:
                for index in pending[:detail_budget]:
                    tasks.create_task(enrich(index, slots))
        except TimeoutError:
            pass

    hits = tuple(row for row, decision in outcome if decision is True)
    complete = (
        snapshot.complete
        and all(decision is not None for _, decision in outcome)
        and len(hits) <= max_return
        and (detail_needed is None or not any(detail_needed(row) for row in hits))
    )
    return EvaluatedSearch(hits[:max_return], site_total, complete)
