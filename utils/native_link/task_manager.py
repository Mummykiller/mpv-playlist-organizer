import uuid
import threading

class TaskManager:
    """
    Manages background tasks and reports progress to the frontend via IPC.
    Allows for task cancellation and multi-step job tracking.
    """
    def __init__(self, send_message_func):
        self.send_message = send_message_func
        self.jobs = {} # { job_id: job_data }
        self.lock = threading.Lock()
        self._cancelled_jobs = set()

    def create_job(self, type_name, label, total=0):
        """Creates a new job and returns its unique ID."""
        job_id = str(uuid.uuid4())
        job_data = {
            "id": job_id,
            "type": type_name,
            "label": label,
            "status": "queued",
            "progress": 0,
            "total": total,
            "can_cancel": True
        }

        with self.lock:
            self.jobs[job_id] = job_data

        self._broadcast_task_update(job_id)
        return job_id

    def update_job(self, job_id, progress=None, status=None, label=None):
        """Updates job state and broadcasts to the UI."""
        job_snapshot = None
        is_finished = False
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return

            # Ignore progress-only updates once cancellation has been requested
            if job_id in self._cancelled_jobs and status is None:
                return

            if progress is not None:
                job["progress"] = progress
            if status is not None:
                job["status"] = status
            if label is not None:
                job["label"] = label

            # Only clean up when the worker explicitly reports a terminal status
            is_finished = status in ("completed", "failed", "cancelled")
            job_snapshot = dict(job)
            if is_finished:
                self.jobs.pop(job_id, None)
                self._cancelled_jobs.discard(job_id)

        self._broadcast_task_update(job_id, removed=is_finished, job_snapshot=job_snapshot)

    def cancel_job(self, job_id):
        """Marks a job for cancellation."""
        job_snapshot = None
        with self.lock:
            job = self.jobs.get(job_id)
            if job:
                self._cancelled_jobs.add(job_id)
                job["status"] = "cancelling"
                job_snapshot = dict(job)

        # Immediate broadcast so UI can show "Cancelling..."
        if job_snapshot is not None:
            self._broadcast_task_update(job_id, job_snapshot=job_snapshot)

    def is_cancelled(self, job_id):
        """Thread-safe check to see if a job has been requested to stop."""
        with self.lock:
            return job_id in self._cancelled_jobs

    def _broadcast_task_update(self, job_id, removed=False, job_snapshot=None):
        """Sends the task state over the bridge."""
        if job_snapshot is not None:
            job_data = job_snapshot
        else:
            with self.lock:
                job = self.jobs.get(job_id)
                job_data = dict(job) if job is not None else None

        if not job_data and not removed:
            return

        self.send_message({
            "action": "task_update",
            "task_id": job_id,
            "removed": removed,
            "task": job_data
        })
