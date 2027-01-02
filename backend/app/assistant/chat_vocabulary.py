"""Reviewed conversational vocabulary. No corpus or user input is loaded at runtime.

Use after masking sensitive spans. Even everyday words can occur in a person's
name or a transaction description, so vocabulary membership alone is insufficient.
"""

WORDS = frozenset("""
a about above absolutely access according account accountability accounts accuracy accurate achieve
achieved achieving across action actionable actions activity actual actually actuals add additional
adjust adjustment advice advise adviser advisor affect afford affordability affordable affordably
afraid after afternoon again against aggressive ago ahead ain't alcohol align all allocate allocating
allocation allocations allow allowance allowed allows almost alone along alongside already alright also
alternate alternatives although always am ambitious amortization amount amounting amounts an and annual
annually anonymized another answer answers anxiety anxious any anyone anything apart apartment app
apparently apply approved approximately apps apr are aren't around as aside ask asked asking assets
assistant at automate automatic automatically autopay available avalanche average averages avoid
avoiding away awesome baby back bad balance balances balancing bank banking bankruptcy banks bar barely
bars baseline basic basically basics be beauty because become becomes been before begin beginner
beginning behavior behaviour behind being below benefits best better between beyond big bigger biggest
bill bills bit biweekly blunt bonds bonus bonuses borrow borrowed borrowing both bottom bought bracket
brainstorm break breakdown breakfast breaking breathe brief briefly bring bringing broad bucket buckets
budget budgeting budgets buffer build building built bullet bullets burnout burnt bus business but buy
buying by calculate calculated calculating calculation calculations calendar calm came can can't cancel
canceled cancelled cancelling cannot cant cap capped car card cards care career cars case cash cashflow
casual catch catching categories category cause caused causes cent cents certain certainly challenge
change changed changes changing charge charges chart charts chat cheap cheaper cheapest check checking
checklist chequing child childcare children choice choices choose choosing chose clarification clarify
clear close closing clothes clothing coach coaching coffee collection collections college combine come
comfortable coming commission commissions commitment commitments committed common commute commuting
compare compared comparing comparison comparisons complex complicated compound compounded compounding
concern concerned concerns condo confidence confident confused confusing confusion conservative
conserve consider considering consistent consolidate consolidation context continue continuing contract
contractor contributed contribution contributions convenience conversation conversion convert convince
cooking cool correct cost costing costly costs could could've couldn't count counted counting couple
cover covered covering covers create creating credit currencies currency current currently cushion cut
cuts cutting daily damage dashboard data date dates day daycare days deadline deadlines debit debt
debts decide decision decrease decreased decreasing deduction deductions deeper default defaulted
deficit definitely delay delayed delete delivery demonstrate dental depending deposit deposits depth
describe desires despite detail detailed details detect diagram did didn't didnt difference differences
different difficult dine dining dinner direct disaster discipline disciplined discount discounts
discouraged discretionary discuss discussion display disposable distance distribute diversification
diversified divide do doable does doesn't dog doing dollar dollars domestic don't donations done dont
doubt down downpayment draw dream drinks drivers driving dropped due duplicate during each earlier
earliest early earn earned earning earnings easier easiest easily easy eaten eating edit education
effects either elaborate electricity electronics else embarrassed emergencies emergency employed
employee employees employer employers employment encourage end ending ends enjoy enjoying enough
entertainment entire equal equally equity especially essential essentials estate estimate estimated
estimates estimating even evening evenly eventually ever every everyday everyone everything exact
exactly exactness example examples exceeded except exchange excited exciting exclude excluding exercise
exhausted expand expect expected expenditure expenditures expense expenses expensive expire expired
expires explain explaining explains explanation export extend extra factor factors fair fall false
families family faster fastest fee feel feeling feelings feels fees felt few fhsa figure figures filter
filtered finance financed finances financial financially financing find finding fine finish fitness
fixed flexible flight flights flow focus focused focusing follow food for forecast foreign forget
format fortnight fortnightly found fraud fraudulent free freelance frequency frequent frequently
friends from frustrated fuel full fun fund funded funding funds furnishings furniture future gap gas
general generally gentle get gets getting gift gifts give given go goal goals goes going gone gonna
good goods got gotta gotten graduate graduation grants graph graphs great grew groceries grocery gross
group grouped grouping groupings groups grow growing growth guess guidance guide guilty gym habit
habits had hadn't happen happened happening happens happy hard harder hardly harsh has hasn't hate have
haven't havent having he he'd he'll he's health heat heating heavily hello help helped helpful
helpfulness helping helps her here's hers herself hey hi hidden high higher highest him himself his
history hit hitting hobbies holiday holidays home homeowner homeowners honest honestly hope hopeful
horizon hotel hour hourly hours house household households housing how how'd how's however huge hustle
hydro hypothetical i i'd i'll i'm i've identify if ignore illustrate im imagine impact important
imported impossible improve improving impulse impulsive in inaccurate include included includes
including income inconsistent incorrect increase increased increases increasing indeed independence
independent index inflation inflow inflows information inside insolvency installments instalments
instead instructions insurance interest internal international internet internship into intro invest
invested investing investment investments irregular is isn't isnt issue issues it it'll it's its itself
jargon job jobs jump just justifications keep keeping keeps kept kids kind kitchen ladder laid landlord
language large larger largest last late lately later latest laundry layoffs lazy learn learning lease
least leave leaves leaving left leftover leftovers legal lend lender lenders lending less let let's
lets liabilities life lifestyle like liked likely likes limit limited limits line lines liquid
liquidity list little live living loan loans local logged login long longer look looking looks losing
loss lost love low lower lowest lump lunch lunches made mainly maintain maintaining maintenance major
make makes making manage manageable managed managing mandatory many map marginal market markets
marriage married masked match matched matching math maximise maximize maximum may maybe me meal meals
mean meaning meaningful means meantime medical medicine meet meeting member members membership
memberships memory mentioned merchant merchants message mid might might've milestone milestones mind
mine minimize minimum minor minus minute minutes missed missing mistake mistakes mobile modeling
modelling moderate money monitor monitoring month monthly months more morning mortgage mortgages most
mostly motivate motivated motivation move moved movies moving much multiple multiply music must mustn't
my myself nah near nearly necessities need needed needing needs negotiate negotiation neither nervous
net never new next nice no nobody none nope nor normal normally not nothing notice noticed now numbers anymore
occasionally of off offer offers offs often ok okay old older on once one ongoing online only open
opened optimize option options or order ordering orders ordinary organise organize other others
otherwise our ours ourselves out outflow outflows outside outstanding over overall overbudget overdue
overrun overshoot overspend overspending overspent overtime overview overwhelm overwhelmed overwhelming
owe owed owes owing own owned owner ownership owning paid paragraph parents parking part partial
partner parts passive past path pattern patterns pause paused pay paycheck paychecks paycheque
paycheques paying payment payments payoff payroll pays peace penalties penalty pending pension people
per percent percentage percentages perfect perhaps period periods permission person personal personally
pet pets pharmacy phone phrase pick pie plain plan planned planning plans please plus point portfolio
portfolios portion possible possibly posted postpone postponed practical predict prediction prefer
preferences prefers premium premiums prep prepared prepayment pressure pretax pretty prevent previous
previously price prices principal priorities prioritise prioritize prioritized prioritizing priority
privacy private probably problem problems profile progress projected projection projections promotion
prompt property proportion protect proud provide public purchase purchased purchases put quality
quarter quarterly quarters question questions quick quicker quickly quit quite quitting rainy raise
raised range rank ranked rarely rate rates rather ratio reach reaching reaction read ready real
realistic really reason reasonable reasons reassurance reassuring receive received receiving recent
recently recommend recommendation recommendations recommended records recover recovery recurring reduce
reduced reducing reduction refinance refund refunds registered regret regretful regretting regular
regularly reimbursement relative relax relieved relocate relocation remain remaining remember reminder
reminders remove renew renewal renovation renovations rent rental rented renter renting repair repairs
repay repaying repayment repeat repeated rephrase replace replaced replacing replies reply report
reports request require required reserve reserves reset resp respond response rest restaurant
restaurants result results retirement return returned returns review reviewed reviewing revise revised
rides rideshare right rise risk risks robust room roommate roommates rough roughly round rounding
routine routines rrsp safe safely safer safety said salaries salary same sankey save saved saves saving
savings saw say saying scam scared scenario scenarios schedule scheduled scholarship school score
search secure securities security see seeing seems sell selling sensitive separate separately seriously
service services set setbacks setting settings settle severance share shares sharing she she'd she'll
she's shift shopping short shorten shorter shortfall should should've shouldn't show showing shown side
sign signed similar simple simpler simplest simplify simplifying simply since single sinking situation
sketch skip slow slower slowly small smaller smallest snacks snowball so software sold solve solving
some somebody someone something sometimes somewhat soon sooner sorry sort sounds spare specific spend
spending spent spike spikes split splurge spot spouse spread stable start starter starting starts
statement statements stay staying steady step steps stick sticking still stipend stocks stop store
stores straightforward streaming stress stressed stressful struggle struggling stuck student students
subscription subscriptions substantial subtract such sudden suggest suggestions sum summaries summarise
summarize summary supermarket supplies support suppose sure surplus surprise surprises suspicious
sustainable switch table take takeaway takeaways takehome takeout takes taking talk talking target
targets taught tax taxable taxes taxi teach television tell template tempted tenant term terms tfsa
than thank thanks that that's thats the their theirs them themselves then there's therefore these they
they'd they'll they're they've think thinking thinks this those though thought through throughout time
timeline timelines timing tip tips tired to today together tolerance tomorrow tonight too took top
total totals tough toward towards track tracking trade tradeoff tradeoffs train transaction
transactions transfer transfers transit transport transportation travel traveling travelling treating
trend trends trim trimming trip trips true truth try trying tuition typical uncertain unclear
uncomfortable under understand understanding understood unemployed unemployment unexpected university
unless unlikely unlimited unnecessary unsure until unusual up upcoming update updating upfront upload
uploaded upset urgent us use used useful using usually utilities utility utilization vacation vague
valuable values variable variance vehicle versus very via view views visual visualisation visualise
visualization visualize vs wage wages wait waiting walk wallet wanna want wanted wanting wants was
wasn't waste wasted wasting watch water we we'd we'll we're we've wealth wedding week weekday weekdays
weekend weekends weekly weeks welcome well were weren't what what's whatever when when's whenever where
where's whereas wherever whether which while who who's whoever whole whom whose why why's wifi will
willing wish with withdrawal withdrawals withdrawn withholding within without won't words work worked
working works worried worries worry worse worst worth would would've wouldn't wrong yeah year yearly
years yep yes yesterday yet you you'd you'll you're you've your yours yourself yourselves
""".split())
