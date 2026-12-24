"""Run one independently supervised consumer. RQ assigns a unique worker ID."""

from redis import Redis
from rq import Worker
from rq.serializers import JSONSerializer

from .database import settings
from .ingestion import QUEUES


def worker():
    return Worker(
        [q.name for q in QUEUES],
        connection=Redis.from_url(settings.redis_url),
        serializer=JSONSerializer,
        worker_ttl=45,
        job_monitoring_interval=10,
        maintenance_interval=30,
    )


if __name__ == "__main__":
    worker().work()
