"""Input validation and presentation only; the notebook owns all analytical SQL."""
from datetime import UTC, datetime
import math
import matplotlib.pyplot as plt
import pandas as pd
import seaborn as sns
from IPython.display import Markdown, display

DEPTH_COLORS = {'<70 km': '#137D91', '70–<300 km': '#D98A38', '≥300 km': '#7659A4', 'unavailable': '#89949C'}


def prepare(start_text, end_text, minimum):
    try:
        start = datetime.fromisoformat(start_text.replace('Z', '+00:00'))
        end = datetime.fromisoformat(end_text.replace('Z', '+00:00'))
    except (ValueError, AttributeError) as error:
        raise ValueError('START_UTC and END_UTC must be ISO8601 strings ending in Z.') from error
    if any(not value.endswith('Z') for value in (start_text, end_text)):
        raise ValueError('Use explicit UTC strings ending in Z.')
    if any((d.hour, d.minute, d.second, d.microsecond) != (0, 0, 0, 0) for d in (start, end)):
        raise ValueError('Use UTC midnight boundaries so every daily bin has equal exposure.')
    days = (end-start).days
    if not 7 <= days <= 31 or start.year < 2000 or end > datetime.now(UTC):
        raise ValueError('Choose 7–31 whole UTC days, beginning in 2000 or later, with an upper bound in the past.')
    if type(minimum) not in (int, float) or not math.isfinite(minimum) or not 4 <= minimum <= 7:
        raise ValueError('MIN_MAGNITUDE must be a finite number from 4.0 to 7.0; the retrieval floor is fixed at 4.0.')
    return start, end, days


def prose(value):
    display(Markdown(value))


def number(value, digits=1):
    return 'unavailable' if pd.isna(value) else f'{value:,.{digits}f}'


def theme():
    sns.set_theme(style='whitegrid', context='notebook', rc={
        'figure.dpi': 140, 'figure.facecolor': 'white', 'axes.facecolor': '#F8FAFC',
        'axes.spines.top': False, 'axes.spines.right': False, 'grid.color': '#DCE3E8',
        'grid.linewidth': .6, 'text.color': '#233547', 'axes.labelcolor': '#233547',
        'font.family': 'DejaVu Sans', 'text.parse_math': False})
    pd.set_option('display.max_columns', 20)
    pd.set_option('display.width', 180)


def finish_chart(fig, title, subtitle, source):
    fig.suptitle(title, x=.085, ha='left', fontsize=17, fontweight='bold', y=.985)
    fig.text(.085, 1 - .43/fig.get_figheight(), subtitle, fontsize=10, color='#526779')
    fig.text(.085, .025, source, fontsize=8, color='#526779')
    fig.subplots_adjust(left=.085, right=.97, top=1-.95/fig.get_figheight(),
                        bottom=max(.16, 1.0/fig.get_figheight()), wspace=.28, hspace=.36)
    plt.show()
