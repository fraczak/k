PAPER = k-paper
PAPERS = k-paper k-transducer-compiler uvm factorization
TEX = pdflatex -interaction=nonstopmode
BIBTEX = bibtex

.PHONY: all pdf clean arxiv

all: pdf

pdf: $(addsuffix .pdf,$(PAPERS))

factorization.pdf: factorization.tex factorization.bib
	$(TEX) -halt-on-error $<
	$(BIBTEX) $(basename $@)
	$(TEX) -halt-on-error $<
	$(TEX) -halt-on-error $<

%.pdf: %.tex
	$(TEX) $<
	$(TEX) $<

arxiv: $(PAPER).pdf
	tar -czvf arxiv-submission.tar.gz $(PAPER).tex
	@echo "Created arxiv-submission.tar.gz for arXiv upload"

clean:
	rm -f factorization.bbl factorization.blg
	rm -f $(foreach p,$(PAPERS),$(p).aux $(p).log $(p).out $(p).toc $(p).pdf) arxiv-submission.tar.gz
