"""
Usage (run from the backend folder with the virtual environment on):
python ../scripts/measure_extraction_time.py <path-to-certificate-file> [runs]
"""

import os
import sys
import statistics
import time


BACKEND_DIR = os.path.join(os.path.dirname(__file__), '..', 'backend')
sys.path.insert(0, os.path.abspath(BACKEND_DIR))

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'accredia.settings')

import django

django.setup()

from core.upload_views import _compute_certificate_profile_and_cvs  # noqa: E402


SLA_SECONDS = 5.0


def main():
    if len(sys.argv) < 2:
        print(
            'Usage: python ..\\scripts\\measure_extraction_time.py '
            '<path-to-certificate-file> [runs]'
        )
        return

    path = sys.argv[1]
    runs = int(sys.argv[2]) if len(sys.argv) >= 3 else 10

    timings = []
    for run_number in range(1, runs + 1):
        start = time.perf_counter()
        _compute_certificate_profile_and_cvs(os.path.basename(path), raw_text='')
        elapsed = time.perf_counter() - start
        timings.append(elapsed)
        print(f'Run {run_number}: {elapsed:.3f}s')

    average = statistics.mean(timings)
    slowest = max(timings)
    within_sla = sum(timing <= SLA_SECONDS for timing in timings)
    percentage = (within_sla / runs * 100) if runs else 0

    print(f'Average: {average:.3f}s')
    print(f'Slowest: {slowest:.3f}s')
    print(f'Within 5.0s: {within_sla}/{runs} ({percentage:.1f}%)')


if __name__ == '__main__':
    main()
