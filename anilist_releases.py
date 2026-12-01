from datetime import datetime, timedelta, timezone
import json
import urllib.request
import ssl
import sys
import os
import logging

from utils.cli_base import BaseCLI, setup_script_env

setup_script_env()

# AniList GraphQL API endpoint
ANILIST_API_URL = "https://graphql.anilist.co"

def get_today_airing_anime(start_timestamp, end_timestamp, page=1, per_page=50, is_ping=False):
    """
    Fetches anime airing today from AniList API within the given UTC timestamp range.
    """
    full_query = """
    query AiringSchedule($page: Int, $perPage: Int, $airingAt_greater: Int, $airingAt_lesser: Int) {
      Page(page: $page, perPage: $perPage) {
        pageInfo {
          total
          currentPage
          lastPage
          hasNextPage
          perPage
        }
        airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser, sort: TIME) {
          id
          airingAt
          timeUntilAiring
          episode
          media {
            id
            title {
              romaji
              english
              native
            }
            coverImage {
              large
            }
          }
        }
      }
    }
    """

    ping_query = """
    query AiringSchedule($page: Int, $perPage: Int, $airingAt_greater: Int, $airingAt_lesser: Int) {
      Page(page: $page, perPage: $perPage) {
        pageInfo {
          hasNextPage
        }
        # Fetch only the airingAt timestamp for a lightweight but robust check.
        airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser, sort: TIME) {
          airingAt
        }
      }
    }
    """

    query = ping_query if is_ping else full_query
    variables = {
        'page': page,
        'perPage': per_page,
        'airingAt_greater': start_timestamp,
        'airingAt_lesser': end_timestamp
    }

    data = json.dumps({'query': query, 'variables': variables}).encode('utf-8')
    headers = {'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0'}
    req = urllib.request.Request(ANILIST_API_URL, data=data, headers=headers)

    # --- Attempt 1: Secure connection using default SSL context ---
    # Define path for custom CA bundle
    script_dir = os.path.dirname(os.path.abspath(__file__))
    custom_ca_file = os.path.join(script_dir, 'data', 'ca.pem')

    try:
        if os.path.exists(custom_ca_file):
            logging.info("Using custom 'ca.pem' for SSL verification.")
            secure_context = ssl.create_default_context(cafile=custom_ca_file)
        else:
            # ssl.create_default_context() uses the system's trusted CAs for verification.
            secure_context = ssl.create_default_context()

        with urllib.request.urlopen(req, context=secure_context, timeout=15) as response:
            return json.loads(response.read().decode('utf-8'))
    except urllib.error.URLError as e:
        # Check if the error is specifically an SSL certificate verification failure.
        if isinstance(e.reason, ssl.SSLCertVerificationError):
            error_message = (
                "Fatal Error: SSL certificate verification failed. This may be due to an "
                "outdated system certificate store or a corporate proxy intercepting the connection.\n"
                "To resolve this, you can:\n"
                "1. Ensure your operating system and browser are fully updated.\n"
                "2. If on a corporate network, place the required certificate authority file named 'ca.pem' "
                f"inside the 'data' directory located at: {os.path.join(script_dir, 'data')}\n"
                "The connection was aborted to protect your security."
            )
            logging.error(error_message)
            return None
        else:
            # The error was not SSL-related (e.g., DNS failure, connection refused).
            logging.error(f"Error fetching data: {e}")
            return None
    except Exception as e:
        # Catch any other unexpected errors (e.g., JSON decoding).
        logging.error(f"An unexpected error occurred: {e}")
        return None

def convert_utc_to_local(utc_timestamp):
    """
    Converts a UTC Unix timestamp to the local timezone and returns a formatted string.
    """
    if utc_timestamp is None:
        return "N/A"

    utc_dt = datetime.fromtimestamp(utc_timestamp, tz=timezone.utc)
    local_tz = datetime.now().astimezone().tzinfo
    local_dt = utc_dt.astimezone(local_tz)
    return local_dt.strftime("%H:%M")

def main():
    cli = BaseCLI(description="Fetch AniList airing schedule.")
    cli.add_argument('--ping', action='store_true', help='Only fetch the total count of releases.')
    cli.add_argument('--days', type=int, default=0, help='Day offset from today (e.g., 1 for tomorrow).')
    args = cli.parse_args()

    if not -30 <= args.days <= 30:
        cli.parser.error("--days must be between -30 and 30.")

    if args.ping:
        # In ping mode, we don't need to print this verbose message.
        pass
    else:
        logging.info(f"Fetching anime episodes releasing (Offset: {args.days} days)...")

    # Get the current time in the user's local timezone
    local_tz = datetime.now().astimezone().tzinfo
    now_local = datetime.now(local_tz)

    # Determine the start and end of the target day in the local timezone
    target_date_local = now_local + timedelta(days=args.days)
    start_of_day_local = target_date_local.replace(hour=0, minute=0, second=0, microsecond=0)
    end_of_day_local = start_of_day_local + timedelta(days=1) - timedelta(microseconds=1)

    # Convert the local start and end times to UTC timestamps for the API query
    start_timestamp_utc = int(start_of_day_local.astimezone(timezone.utc).timestamp())
    end_timestamp_utc = int(end_of_day_local.astimezone(timezone.utc).timestamp())

    all_schedules = []
    page = 1
    total_from_api = 0
    has_next_page = True

    # --- Ping Logic ---
    if args.ping:
        all_airing_ats = []
        page = 1
        has_next_page = True
        while has_next_page and page <= 5: # Safety limit of 5 pages
            data = get_today_airing_anime(start_timestamp_utc, end_timestamp_utc, page=page, is_ping=True)
            if not data:
                sys.exit("Failed to ping AniList for release timestamps.")

            page_data = ((data or {}).get('data') or {}).get('Page') or {}
            schedules = page_data.get('airingSchedules') or []
            page_info = page_data.get('pageInfo') or {}

            all_airing_ats.extend([
                s['airingAt'] for s in schedules
                if isinstance(s, dict) and s.get('airingAt') is not None
            ])

            has_next_page = bool(page_info.get('hasNextPage', False))
            page += 1

        # The output is now a list of all timestamps for the day.
        # The native host will compare this list to the cached list.
        # We also include the total count for backwards compatibility and potential future use.
        print(json.dumps({"airingAt_list": all_airing_ats, "total": len(all_airing_ats)}))
        return # End execution after ping.

    while has_next_page and page <= 5:
        data = get_today_airing_anime(start_timestamp_utc, end_timestamp_utc, page=page)
        if not data:
            break

        page_data = ((data or {}).get('data') or {}).get('Page') or {}
        schedules = page_data.get('airingSchedules') or []
        page_info = page_data.get('pageInfo') or {}

        if page == 1: # Capture the total from the first page response
            total_from_api = page_info.get('total') or 0

        all_schedules.extend(s for s in schedules if isinstance(s, dict))

        has_next_page = bool(page_info.get('hasNextPage', False))
        page += 1

    if not all_schedules:
        # Even if there are no releases for the day, we should report the total
        # count from the API if we got it, as it might be non-zero for other pages.
        print(json.dumps({"releases": [], "total": total_from_api}))
        return

    all_schedules.sort(key=lambda x: x.get('airingAt') if isinstance(x.get('airingAt'), (int, float)) else 0)

    output_data = []
    now_utc_timestamp = datetime.now(timezone.utc).timestamp()
    for schedule in all_schedules:
        media = schedule.get('media') or {}
        title_dict = media.get('title') or {}
        title = title_dict.get('english') or title_dict.get('romaji') or title_dict.get('native') or 'Unknown Title'
        episode = schedule.get('episode')
        airing_at_utc = schedule.get('airingAt')

        local_airing_time = convert_utc_to_local(airing_at_utc)

        output_data.append({
            'id': media.get('id'),
            'title': title,
            'episode': episode,
            'airing_at': local_airing_time,
            'cover_image': (media.get('coverImage') or {}).get('large', '')
        })

    # Find the timestamp of the next episode that hasn't aired yet.
    next_airing_at = None
    for schedule in all_schedules:
        airing_at = schedule.get('airingAt')
        if isinstance(airing_at, (int, float)) and airing_at > now_utc_timestamp:
            next_airing_at = airing_at
            break # Since the list is sorted, the first one we find is the next one.

    # Structure the final output to include the total count
    final_output = {
        "releases": output_data,
        "total": total_from_api, # Use the authoritative total from the API
        "next_airing_at": next_airing_at, # Add the timestamp for the next release
        "raw_schedules_for_cache": all_schedules # Provide the raw data for caching purposes
    }
    print(json.dumps(final_output, indent=4))

if __name__ == "__main__":
    main()
