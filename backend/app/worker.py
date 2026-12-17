"""Start one serial import worker per local Redis instance."""

from redis import Redis
from rq import Worker
from rq.serializers import JSONSerializer

from .database import settings
from .ingestion import QUEUE_NAME

if __name__ == "__main__":
    Worker(
        [QUEUE_NAME],
        connection=Redis.from_url(settings.redis_url),
        name="repomind-local",
        serializer=JSONSerializer,
    ).work()
